// 本机绑了哪台 Hub（docs/hub.md 6.1、6.4、第 7 节）：Hub 地址、绑的是 Hub 上哪一条绑定、哪个账号、权限开关、
// 飞书深链要不要先问；Hub 上可能还留着、本机要撤回的那几条（`cleanups`）；最近一次绑的是哪台 Hub。存在 hub_local_meta 的
// `binding`、`cleanups`、`last_hub_url` 三个键，一起读、一起写（同一个事务）。私钥不在这里（它在 `<db>.identity.json`，handoff-identity.ts）。
//
// 进程里缓存一份，读改写排成一队（理由同 im/meta.ts：两处同时改，后写的会把先写的整份盖掉）。
//
// 跨端的那一半（绑定要先去 Hub 换、解绑要去 Hub 解）靠三样东西收敛，缺一样都会出现「本机和 Hub 说的相反」：
//  · **绑定号**（`bindingId`）：每一条绑定一个号，本机出发前自己定（hub-client.ts `newBindingId`），Hub 拿它当主键。
//    本机发起的撤回只撤那个号（Hub `POST /_hub/unbind`），已经不在了就什么也不删 —— 迟到的撤回删不到之后新绑的那条。
//  · **待撤回**（`cleanups`）：出发去绑之前先记一笔「这个号要是没记成绑定，就去 Hub 撤回」，记成绑定的那一下同一个
//    事务里划掉；解绑时把旧的号记进来。答复丢了、Hub 联系不上、绑定作废，这一笔都留着，cleanup.ts 隔一阵自己重试，
//    Hub 答了撤成才划掉。Hub 撤回时给这个号留墓碑，之后迟到的、带这个号的创建一律拒，所以撤回和创建谁先到 Hub，
//    结局都是「这个号没有绑定」；网络结果不确定也总能收敛，而且按号撤，重试不会误伤。
//    每一笔同一时刻只有一个主人（`withCleanupScope`）：在途的绑定、正在解绑的那一下占着自己那一笔，cleanup.ts 只接手
//    没人占着的（进程重启后一笔都没人占，全归它）—— 不然它会把一次还在正常进行的绑定撤掉。
//  · **绑定代号**（`lifecycle`，只在进程里）：换上一条新绑定、解绑（包括取消一次在途的绑定）都加一。跨网络的
//    本机回写出发时记下代号，回来写时带上（`at`），代号变了就不写：绑定作废、旧会话的账号信息不落到新绑定上、
//    飞书那一问不答到换过的绑定上。
// 同一时刻只许一次绑定在途（`withHubBindClaim`）；在途时关掉「允许经 Hub 访问」记在它身上，绑成了也是关着的。
//
// 这两样「占着」都只在进程里，占着的人一走（不论正常返回还是抛错）就必须放开，否则那一笔再也没人管、直到重启
// （审查实测过：解绑写库失败后占着没放，后台和手动重试都不再动它）。所以不单独给「占 / 放」，只给作用域：
// 在 `work` 里占的，`work` 一结束（finally）统一放开。
import { eq, inArray } from "drizzle-orm";
import { DEFAULT_HUB_LOCAL_PERMISSIONS, HUB_BINDING_ID_PATTERN, type HubLocalPermissions, type HubTunnelAccount } from "@navi/shared/hub";
import { db } from "../db/index.js";
import { hubLocalMeta } from "../db/schema.js";

export type HubLocalBinding = {
  /** Hub 的源（`https://navi.example.com`），不带路径和结尾的斜杠。 */
  hubUrl: string;
  /** Hub 上这一条绑定的号。旧数据里没有是 null：那种解绑时 Hub 上那条要去 Hub 上解。 */
  bindingId: string | null;
  account: HubTunnelAccount;
  boundAt: string;
  enabled: boolean;
  permissions: HubLocalPermissions;
  /** 绑定时飞书深链是用户自己填的别的地址：设置页先问一句再改。答过（改或不改）就清掉。 */
  feishuLinkPending: boolean;
};

/** Hub 上可能还留着、要撤回的一条。`why`：bind = 绑定没记成（作废、答复丢了），unbind = 解绑时没解成。 */
export type HubCleanup = { hubUrl: string; bindingId: string; why: "bind" | "unbind"; since: string; lastError: string | null };

export type HubLocalState = {
  binding: HubLocalBinding | null;
  cleanups: HubCleanup[];
  /** 最近一次绑的是哪台 Hub，解绑后还留着：飞书卡片的链接解绑不回改（feishu-link.ts），得认得出它指的是 Hub。 */
  lastHubUrl: string | null;
};

/** 改的时候只给绑定和待撤回；`lastHubUrl` 由 `updateHubState` 跟着绑定记。 */
type HubStateChange = Pick<HubLocalState, "binding" | "cleanups">;

const BINDING_KEY = "binding";
const CLEANUPS_KEY = "cleanups";
const LAST_HUB_KEY = "last_hub_url";
let cached: HubLocalState | null = null;
let queue: Promise<unknown> = Promise.resolve();
let lifecycle = 0;

function serialized<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.catch(() => undefined);
  return run;
}

function parseBinding(raw: string | undefined): HubLocalBinding | null {
  try {
    const parsed = raw ? JSON.parse(raw) as Partial<HubLocalBinding> : null;
    if (!parsed || typeof parsed.hubUrl !== "string" || !parsed.account || typeof parsed.account.name !== "string") return null;
    return {
      hubUrl: parsed.hubUrl,
      bindingId: typeof parsed.bindingId === "string" && HUB_BINDING_ID_PATTERN.test(parsed.bindingId) ? parsed.bindingId : null,
      account: parsed.account,
      boundAt: typeof parsed.boundAt === "string" ? parsed.boundAt : new Date().toISOString(),
      enabled: parsed.enabled !== false,
      // 存下的开关缺哪一项按默认补（以后加开关不用迁移）；终端缺了一律按关。
      permissions: { ...DEFAULT_HUB_LOCAL_PERMISSIONS, ...(parsed.permissions ?? {}) },
      feishuLinkPending: parsed.feishuLinkPending === true,
    };
  } catch {
    // 读不懂就当没绑：不连 Hub 是安全的那一边。设置页会显示「未绑定」，重新绑一次就好。
    console.warn("[navi] 存着的 Hub 绑定读不懂，当作没绑定：在设置 → Hub 里重新绑定");
    return null;
  }
}

function parseCleanups(raw: string | undefined): HubCleanup[] {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is HubCleanup => !!entry && typeof entry.hubUrl === "string"
      && typeof entry.bindingId === "string" && HUB_BINDING_ID_PATTERN.test(entry.bindingId))
      .map((entry) => ({ ...entry, why: entry.why === "unbind" ? "unbind" : "bind", lastError: entry.lastError ?? null }));
  } catch {
    console.warn("[navi] 存着的「Hub 上待撤回的绑定」读不懂，丢掉：Hub 上要是还留着，去 Hub 的「我的账号」里解绑");
    return [];
  }
}

function parseText(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function load(): Promise<HubLocalState> {
  if (cached) return cached;
  const rows = await db.select().from(hubLocalMeta).where(inArray(hubLocalMeta.key, [BINDING_KEY, CLEANUPS_KEY, LAST_HUB_KEY]));
  const raw = (key: string) => rows.find((row) => row.key === key)?.value;
  const binding = parseBinding(raw(BINDING_KEY));
  cached = { binding, cleanups: parseCleanups(raw(CLEANUPS_KEY)), lastHubUrl: binding?.hubUrl ?? normalizeHubUrl(raw(LAST_HUB_KEY) && parseText(raw(LAST_HUB_KEY)!)) };
  return cached;
}

export function hubLocalState(): Promise<HubLocalState> {
  return cached ? Promise.resolve(cached) : serialized(load);
}

export async function hubBinding(): Promise<HubLocalBinding | null> {
  return (await hubLocalState()).binding;
}

/** 缓存里的那一份。只给同步的读者（health）用：启动时 hubBinding() 读过一次之后才有。 */
export function hubBindingCached(): HubLocalBinding | null {
  return cached?.binding ?? null;
}

/** 最近一次绑的那台 Hub 的地址，同上：给同步拼卡片链接的地方用。 */
export function lastHubUrlCached(): string | null {
  return cached?.lastHubUrl ?? null;
}

/** 此刻的绑定代号。 */
export function hubLifecycle(): number {
  return lifecycle;
}

/** 一次在途的绑定。`disabled`：在途时关掉了「允许经 Hub 访问」，绑成了也是关着的。 */
export type HubBindClaim = { disabled: boolean };
let inFlight: HubBindClaim | null = null;

/** 占住「正在绑定」跑 `work`，结束就放开。已经有一次在途就不跑、回 `busy()`。 */
export async function withHubBindClaim<T>(busy: () => T, work: (claim: HubBindClaim) => Promise<T>): Promise<T> {
  if (inFlight) return busy();
  const claim: HubBindClaim = { disabled: false };
  inFlight = claim;
  try {
    return await work(claim);
  } finally {
    if (inFlight === claim) inFlight = null;
  }
}

export function hubBindInFlight(): HubBindClaim | null {
  return inFlight;
}

const held = new Set<string>();

/** 一次操作对待撤回的占用。`hold`：占住这一笔（按号），已经有别的主人回 false；`holds`：这一笔是不是我占着。 */
export type CleanupScope = { hold: (bindingId: string) => boolean; holds: (bindingId: string) => boolean };

/** 在途的绑定、解绑、cleanup.ts 接手都在这里面占；`work` 一结束（正常返回或抛错）占过的全部放开。 */
export async function withCleanupScope<T>(work: (scope: CleanupScope) => Promise<T>): Promise<T> {
  const mine = new Set<string>();
  const scope: CleanupScope = {
    hold: (bindingId) => {
      if (mine.has(bindingId)) return true;
      if (held.has(bindingId)) return false;
      held.add(bindingId);
      mine.add(bindingId);
      return true;
    },
    holds: (bindingId) => mine.has(bindingId),
  };
  try {
    return await work(scope);
  } finally {
    for (const bindingId of mine) held.delete(bindingId);
  }
}

/** `change` 回它表示「这一次不写」。 */
export const UNCHANGED = Symbol("unchanged");

export type HubStateWrite = { applied: boolean; state: HubLocalState; lifecycle: number };

/**
 * 改本机这一份（绑定 + 待撤回，一个事务写）。`change` 拿到当前这一份，回新的一份或 `UNCHANGED`。`at`：出发时记下的
 * 代号，和此刻的不一样就不写（applied: false）。`bump`：这一次换上了一条新绑定或者是收回（解绑、取消在途的绑定），
 * 写完代号加一，在途的回写随之作废。
 */
export function updateHubState(
  change: (current: HubLocalState) => HubStateChange | typeof UNCHANGED | Promise<HubStateChange | typeof UNCHANGED>,
  options: { at?: number; bump?: boolean } = {},
): Promise<HubStateWrite> {
  return serialized(async () => {
    const current = await load();
    if (options.at !== undefined && options.at !== lifecycle) return { applied: false, state: current, lifecycle };
    const changed = await change(current);
    if (changed === UNCHANGED) return { applied: false, state: current, lifecycle };
    const next: HubLocalState = { ...changed, lastHubUrl: changed.binding?.hubUrl ?? current.lastHubUrl };
    const updatedAt = new Date().toISOString();
    await db.transaction(async (tx) => {
      for (const [key, value] of [[BINDING_KEY, next.binding], [CLEANUPS_KEY, next.cleanups.length ? next.cleanups : null], [LAST_HUB_KEY, next.lastHubUrl]] as const) {
        if (value === null) await tx.delete(hubLocalMeta).where(eq(hubLocalMeta.key, key));
        else {
          const text = JSON.stringify(value);
          await tx.insert(hubLocalMeta).values({ key, value: text, updatedAt }).onConflictDoUpdate({ target: hubLocalMeta.key, set: { value: text, updatedAt } });
        }
      }
    });
    cached = next;
    if (options.bump) lifecycle++;
    return { applied: true, state: next, lifecycle };
  });
}

/** 只改绑定那一半的简写。 */
export async function updateHubBinding(
  change: (current: HubLocalBinding | null) => HubLocalBinding | null | typeof UNCHANGED | Promise<HubLocalBinding | null | typeof UNCHANGED>,
  options: { at?: number; bump?: boolean } = {},
): Promise<{ applied: boolean; value: HubLocalBinding | null; lifecycle: number }> {
  const write = await updateHubState(async (state) => {
    const binding = await change(state.binding);
    return binding === UNCHANGED ? UNCHANGED : { ...state, binding };
  }, options);
  return { applied: write.applied, value: write.state.binding, lifecycle: write.lifecycle };
}

/** 待撤回里加一笔（同一个号只留一笔）/ 划掉一笔。 */
export function withCleanup(cleanups: HubCleanup[], entry: Omit<HubCleanup, "since" | "lastError">): HubCleanup[] {
  return [...cleanups.filter((item) => item.bindingId !== entry.bindingId), { ...entry, since: new Date().toISOString(), lastError: null }];
}

export function withoutCleanup(cleanups: HubCleanup[], bindingId: string): HubCleanup[] {
  return cleanups.filter((item) => item.bindingId !== bindingId);
}

/**
 * 用户填的 Hub 地址 → 它的源。只收 http(s)、不带路径（Hub 只挂在域名根上）；用户多抄了结尾斜杠或
 * `/claim/…` 这种页面路径也只取源。
 */
export function normalizeHubUrl(input: unknown): string | null {
  if (typeof input !== "string" || !input.trim()) return null;
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  return url.origin;
}
