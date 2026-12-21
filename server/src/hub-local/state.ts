// 本机绑了哪台 Hub（docs/hub.md 6.1、6.4、第 7 节）：Hub 地址、绑的是 Hub 上哪个账号、权限开关、飞书深链
// 要不要先问。存在 hub_local_meta 的 `binding` 键，私钥不在这里（它在 `<db>.identity.json`，handoff-identity.ts）。
//
// 进程里缓存一份，读改写排成一队（理由同 im/meta.ts：两处同时改，后写的会把先写的整份盖掉）。
import { eq } from "drizzle-orm";
import { DEFAULT_HUB_LOCAL_PERMISSIONS, type HubLocalPermissions, type HubTunnelAccount } from "@navi/shared/hub";
import { db } from "../db/index.js";
import { hubLocalMeta } from "../db/schema.js";

export type HubLocalBinding = {
  /** Hub 的源（`https://navi.example.com`），不带路径和结尾的斜杠。 */
  hubUrl: string;
  account: HubTunnelAccount;
  boundAt: string;
  enabled: boolean;
  permissions: HubLocalPermissions;
  /** 绑定时飞书深链是用户自己填的别的地址：设置页先问一句再改。答过（改或不改）就清掉。 */
  feishuLinkPending: boolean;
};

const KEY = "binding";
let cached: { value: HubLocalBinding | null } | null = null;
let queue: Promise<unknown> = Promise.resolve();

function serialized<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.catch(() => undefined);
  return run;
}

async function load(): Promise<HubLocalBinding | null> {
  if (cached) return cached.value;
  const raw = (await db.select({ value: hubLocalMeta.value }).from(hubLocalMeta).where(eq(hubLocalMeta.key, KEY))).at(0)?.value;
  let value: HubLocalBinding | null = null;
  try {
    const parsed = raw ? JSON.parse(raw) as Partial<HubLocalBinding> : null;
    if (parsed && typeof parsed.hubUrl === "string" && parsed.account && typeof parsed.account.name === "string") {
      value = {
        hubUrl: parsed.hubUrl,
        account: parsed.account,
        boundAt: typeof parsed.boundAt === "string" ? parsed.boundAt : new Date().toISOString(),
        enabled: parsed.enabled !== false,
        // 存下的开关缺哪一项按默认补（以后加开关不用迁移）；终端缺了一律按关。
        permissions: { ...DEFAULT_HUB_LOCAL_PERMISSIONS, ...(parsed.permissions ?? {}) },
        feishuLinkPending: parsed.feishuLinkPending === true,
      };
    }
  } catch {
    // 读不懂就当没绑：不连 Hub 是安全的那一边。设置页会显示「未绑定」，重新绑一次就好。
    console.warn("[navi] 存着的 Hub 绑定读不懂，当作没绑定：在设置 → Hub 里重新绑定");
  }
  cached = { value };
  return value;
}

export function hubBinding(): Promise<HubLocalBinding | null> {
  return cached ? Promise.resolve(cached.value) : serialized(load);
}

/** 缓存里的那一份。只给同步的读者（health）用：启动时 hubBinding() 读过一次之后才有。 */
export function hubBindingCached(): HubLocalBinding | null {
  return cached?.value ?? null;
}

/** 改绑定。`change` 拿到当前这一份（可能是 null），回新的一份（null = 解绑）。 */
export function updateHubBinding(change: (current: HubLocalBinding | null) => HubLocalBinding | null): Promise<HubLocalBinding | null> {
  return serialized(async () => {
    const next = change(await load());
    if (next) {
      const value = JSON.stringify(next);
      const updatedAt = new Date().toISOString();
      await db.insert(hubLocalMeta).values({ key: KEY, value, updatedAt }).onConflictDoUpdate({ target: hubLocalMeta.key, set: { value, updatedAt } });
    } else {
      await db.delete(hubLocalMeta).where(eq(hubLocalMeta.key, KEY));
    }
    cached = { value: next };
    return next;
  });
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
