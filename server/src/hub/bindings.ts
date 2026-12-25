// Hub 的账号 ↔ 本机绑定（docs/hub.md 6.1）：绑定码、绑定、解绑。表在 db/schema-hub.ts。一个账号可以绑好几台，
// 一台机器同一时刻只属于一个账号（指纹唯一）；请求落到哪一台在 machine-pick.ts。
//
// 服务和 `navi hub bindings / unbind` 管理命令读写的是同一份库，每次都现读，不在进程里缓存。
//
// 解绑要让「已经连着的隧道当场断开」。同一个进程里（网页上解绑、一台机器换绑到别的账号、停用账号）靠
// onBindingsRevoked 的通知；管理命令是另一个进程，通知不到 —— 隧道那一层（tunnel-registry.ts）每次取用
// 隧道、外加每 2 秒整体拿 activeBindingOf 再核一遍，查不到就断。两条都得有：只靠通知漏掉命令行，只靠
// 复核网页解绑要等一拍。
import { randomInt } from "node:crypto";
import { and, eq, isNull, like, lt } from "drizzle-orm";
import type { HubBindCode, HubBindingView } from "@navi/shared/hub";
import { db } from "../db/index.js";
import { hubBindCodes, hubBindings, hubBindingTombstones, users } from "../db/schema.js";
import { fingerprintOf, shortFingerprint } from "../handoff-identity.js";
import { tokenDigest } from "../auth/store.js";
import { id, now } from "../util.js";

export type BindingRow = typeof hubBindings.$inferSelect;

/** 这台电脑叫什么：机主起的名字优先，没起用本机自报的；都没有是空串。 */
export const bindingName = (row: BindingRow): string => row.customName || row.machineName.trim();

/** 绑定码 10 分钟有效（6.1）。 */
export const BIND_CODE_MINUTES = 10;

// 去掉了 0/O、1/I/L 这类看错的字符。12 位约 59 bit：码要靠人抄，但它也是 `/_hub/bind` 唯一的门槛之一
// （另一道是本机签名，攻击者自己的机器签得出来），10 分钟里猜中的概率可以忽略。
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 12;

/** 用户抄码时的大小写、空格、连字符都不算数。 */
export const normalizeBindCode = (code: string): string => code.toUpperCase().replace(/[^0-9A-Z]/g, "");

const formatCode = (code: string): string => code.match(/.{1,4}/g)!.join("-");

/** 给这个人发一个新绑定码，他手上还没用的旧码作废（一人一码，同 issueInvite）。 */
export async function mintBindCode(userId: string): Promise<HubBindCode> {
  const plain = Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
  const expiresAt = new Date(Date.now() + BIND_CODE_MINUTES * 60_000).toISOString();
  const codeId = id();
  await db.transaction(async (tx) => {
    await tx.update(hubBindCodes).set({ usedAt: now() })
      .where(and(eq(hubBindCodes.userId, userId), isNull(hubBindCodes.usedAt)));
    await tx.insert(hubBindCodes).values({ id: codeId, userId, codeHash: tokenDigest(plain), createdAt: now(), expiresAt, usedAt: null });
  });
  return { id: codeId, code: formatCode(plain), expiresAt };
}

/**
 * 这个码绑成了没有、绑成的是哪一条（shared `HubBindCodeState`）。只认换码那一刻记在码上的绑定号：名单里多出来的一台
 * 可能是别处刚绑的，说明不了这个码用没用掉。不是这个人的码、没有这个码都是 null。
 */
export async function bindCodeState(codeId: string, userId: string): Promise<{ state: "waiting" | "void" } | { state: "bound"; binding: BindingRow } | null> {
  const code = (await db.select().from(hubBindCodes).where(and(eq(hubBindCodes.id, codeId), eq(hubBindCodes.userId, userId)))).at(0);
  if (!code) return null;
  if (!code.usedAt) return { state: Date.parse(code.expiresAt) > Date.now() ? "waiting" : "void" };
  const binding = code.bindingId
    ? (await db.select().from(hubBindings).where(and(eq(hubBindings.id, code.bindingId), eq(hubBindings.userId, userId)))).at(0) : undefined;
  return binding ? { state: "bound", binding } : { state: "void" };
}

export type BindOutcome =
  | { ok: true; binding: BindingRow; user: { id: string; name: string }; revoked: string[] }
  | { ok: false; status: 400 | 403 | 409; error: string };

/**
 * 拿绑定码换一条绑定。调用方已经验过本机签名（hub/routes.ts）。码当场作废，同一事务里把这台机器原先那条
 * 拿掉（指纹唯一：同一个账号重绑，或者原先挂在别的账号名下）；这个账号名下别的机器不动。拿掉的指纹回在
 * `revoked` 里，隧道那一层据此断开它的旧连接。同一个账号重绑，起过的名字跟着留下；换了账号不带过去。
 *
 * `bindingId`：这条绑定的号（主键），本机自己定的（shared/src/hub.ts `HubBindRequest.bindingId`），不给就生成。
 * 号已经被别的机器的绑定占着就拒：同一台机器重发同一个号，旧的那条先被顶掉，不算占用。这一号本机已经撤回过
 * （墓碑，`unbindInstance`）也拒：撤回先到、这个创建迟到时，结局是「没绑上」，和本机记下的一致。码不作废。
 */
export async function redeemBindCode(input: { code: string; publicKey: string; machineName: string; bindingId?: string }): Promise<BindOutcome> {
  const digest = tokenDigest(normalizeBindCode(input.code));
  const fingerprint = fingerprintOf(input.publicKey);
  return db.transaction(async (tx): Promise<BindOutcome> => {
    const code = (await tx.select().from(hubBindCodes).where(eq(hubBindCodes.codeHash, digest))).at(0);
    if (!code || code.usedAt || Date.parse(code.expiresAt) <= Date.now()) {
      return { ok: false, status: 400, error: `绑定码不对、已经用过或过期了（${BIND_CODE_MINUTES} 分钟有效）。在 Hub 的「我的账号 → 绑定本机」重新拿一个` };
    }
    const user = (await tx.select().from(users).where(eq(users.id, code.userId))).at(0);
    if (!user || user.status === "suspended") return { ok: false, status: 403, error: "这个绑定码对应的账号已被停用或删除" };
    if (input.bindingId && (await tx.select().from(hubBindingTombstones).where(eq(hubBindingTombstones.bindingId, input.bindingId))).length) {
      return { ok: false, status: 409, error: "这一次绑定本机已经撤回了：重新绑定一次" };
    }
    const rows = await tx.select().from(hubBindings);
    const displaced = rows.filter((row) => row.fingerprint === fingerprint);
    if (input.bindingId && rows.some((row) => row.id === input.bindingId && !displaced.includes(row))) {
      return { ok: false, status: 409, error: "这个绑定号已经被占用了：重新绑定一次" };
    }
    for (const row of displaced) await tx.delete(hubBindings).where(eq(hubBindings.id, row.id));
    const binding: BindingRow = {
      id: input.bindingId ?? id(), userId: user.id, fingerprint, publicKey: input.publicKey, machineName: input.machineName.slice(0, 120),
      customName: displaced.find((row) => row.userId === user.id)?.customName ?? "",
      boundAt: now(), lastSeenAt: null, lastVersion: null, lastWebHash: null, accessEpoch: "",
    };
    await tx.insert(hubBindings).values(binding);
    await tx.update(hubBindCodes).set({ usedAt: now(), bindingId: binding.id }).where(eq(hubBindCodes.id, code.id));
    return { ok: true, binding, user: { id: user.id, name: user.name }, revoked: displaced.map((row) => row.fingerprint) };
  }).then((outcome) => {
    if (outcome.ok && outcome.revoked.length) notifyRevoked(outcome.revoked);
    return outcome;
  });
}

/**
 * 这个码此刻能换到哪个账号的绑定，不作废它（`POST /_hub/bind/preview`）。本机绑定前要给用户看「绑到谁、
 * 管理员是谁」（6.6）。答复和 redeemBindCode 的判据一致，码不对时说的也是同一句。
 */
export async function previewBindCode(code: string): Promise<{ ok: true; user: { id: string; name: string } } | { ok: false; status: 400 | 403; error: string }> {
  const row = (await db.select().from(hubBindCodes).where(eq(hubBindCodes.codeHash, tokenDigest(normalizeBindCode(code))))).at(0);
  if (!row || row.usedAt || Date.parse(row.expiresAt) <= Date.now()) {
    return { ok: false, status: 400, error: `绑定码不对、已经用过或过期了（${BIND_CODE_MINUTES} 分钟有效）。在 Hub 的「我的账号 → 绑定本机」重新拿一个` };
  }
  const user = (await db.select().from(users).where(eq(users.id, row.userId))).at(0);
  if (!user || user.status === "suspended") return { ok: false, status: 403, error: "这个绑定码对应的账号已被停用或删除" };
  return { ok: true, user: { id: user.id, name: user.name } };
}

/**
 * 这台机器现在能不能经 Hub 连进来：有绑定，且绑的账号没被停用。隧道握手和每次心跳都问它
 * （停用账号后隧道当场失效，docs/hub.md 9 第 6 条）。
 */
export async function activeBindingOf(fingerprint: string): Promise<(BindingRow & { userName: string }) | null> {
  const row = (await db.select().from(hubBindings).where(eq(hubBindings.fingerprint, fingerprint))).at(0);
  if (!row) return null;
  const user = (await db.select().from(users).where(eq(users.id, row.userId))).at(0);
  return user && user.status !== "suspended" ? { ...row, userName: user.name } : null;
}

/**
 * 预览 token 里写的机器标识（preview-token.ts `previewMachineOf`，指纹的前 32 位）对应到哪一条启用中的绑定。那里没有
 * 登录、在全 Hub 里找，所以不是恰好一条就当没有（docs/hub.md 13.2）。
 */
export async function activeBindingByMachine(machine: string): Promise<(BindingRow & { userName: string }) | null> {
  if (!/^[a-f0-9]{32}$/.test(machine)) return null;
  const rows = await db.select({ fingerprint: hubBindings.fingerprint }).from(hubBindings).where(like(hubBindings.fingerprint, `${machine}%`));
  return rows.length === 1 ? activeBindingOf(rows[0]!.fingerprint) : null;
}

export async function listBindings(filter: { userId?: string } = {}): Promise<HubBindingView[]> {
  const rows = await db.select().from(hubBindings);
  const names = new Map((await db.select({ id: users.id, name: users.name }).from(users)).map((u) => [u.id, u.name]));
  return rows
    .filter((row) => !filter.userId || row.userId === filter.userId)
    .sort((a, b) => a.boundAt.localeCompare(b.boundAt))
    .map((row) => ({
      userId: row.userId,
      userName: names.get(row.userId) ?? "（账号已不在）",
      fingerprint: row.fingerprint,
      shortFingerprint: shortFingerprint(row.fingerprint),
      machineName: bindingName(row),
      boundAt: row.boundAt,
      lastSeenAt: row.lastSeenAt,
      lastVersion: row.lastVersion,
    }));
}

/**
 * 解绑「这台机器在这个账号名下」的那一条。回被拿掉的那条；对不上（没有，或者这台机器此刻已经换绑到
 * 别的账号名下）就是 null。
 *
 * 账号和指纹一起作删除条件，而且是一条语句：调用方是先列出来、看过归属才决定删的（命令行按账号名选、
 * 网页先查归属），列和删之间这台机器可能被服务换绑给了别人 —— 只按指纹删，删掉的就是别人刚绑上的那条。
 */
export async function unbindMachine(fingerprint: string, userId: string): Promise<BindingRow | null> {
  const row = (await db.delete(hubBindings)
    .where(and(eq(hubBindings.fingerprint, fingerprint), eq(hubBindings.userId, userId)))
    .returning()).at(0) ?? null;
  if (row) notifyRevoked([row.fingerprint]);
  return row;
}

/** 给「这台机器在这个账号名下」的那一条起名，空串 = 用回本机自报的。回改后的那条，对不上是 null。 */
export async function renameMachine(fingerprint: string, userId: string, name: string): Promise<BindingRow | null> {
  return (await db.update(hubBindings).set({ customName: name })
    .where(and(eq(hubBindings.fingerprint, fingerprint), eq(hubBindings.userId, userId)))
    .returning()).at(0) ?? null;
}

/** 墓碑留多久：绑定请求的签名时间戳 Hub 只收前后 2 分钟（routes.ts），之后带这一号的请求不可能再被收下。 */
const TOMBSTONE_MS = 60 * 60_000;

/**
 * 撤回这台机器的 `bindingId` 那一条（本机发起的解绑和撤回，`POST /_hub/unbind`），并记下「这一号撤回了」（墓碑）。
 * 删除只按号：它已经不在了（解过、这台机器又绑了一次）就什么也不删，迟到的撤回删不到之后新绑的那条。墓碑让之后迟到的、
 * 带这一号的创建一律被拒（redeemBindCode）。删除、记墓碑在一个事务里，和创建（也在事务里）在 Hub 上就有唯一的先后：
 * 先建后撤 = 删掉，先撤后建 = 拒掉，结局都是「这一号没有绑定」。回删掉的那条（没有就是 null）。
 */
export async function unbindInstance(fingerprint: string, bindingId: string): Promise<BindingRow | null> {
  const row = await db.transaction(async (tx) => {
    const removed = (await tx.delete(hubBindings)
      .where(and(eq(hubBindings.fingerprint, fingerprint), eq(hubBindings.id, bindingId)))
      .returning()).at(0) ?? null;
    await tx.delete(hubBindingTombstones).where(lt(hubBindingTombstones.at, new Date(Date.now() - TOMBSTONE_MS).toISOString()));
    await tx.insert(hubBindingTombstones).values({ bindingId, fingerprint, at: now() }).onConflictDoNothing();
    return removed;
  });
  if (row) notifyRevoked([row.fingerprint]);
  return row;
}

/**
 * 隧道握手、心跳时记一笔「什么时候、哪个版本」（tunnel-registry.ts）。隧道断了的那一刻再记一笔，时间填
 * 最后一次听到它回话的那一刻：离线页上那句「上次在线是……」说的就是它。
 */
export async function noteBindingSeen(fingerprint: string, seen: { version: string; webHash: string; at?: string }): Promise<void> {
  await db.update(hubBindings).set({ lastSeenAt: seen.at ?? now(), lastVersion: seen.version, lastWebHash: seen.webHash })
    .where(eq(hubBindings.fingerprint, fingerprint));
}

/** 这个账号名下的全部绑定，先绑的在前。 */
export async function bindingsOfUser(userId: string): Promise<BindingRow[]> {
  const rows = await db.select().from(hubBindings).where(eq(hubBindings.userId, userId));
  return rows.sort((a, b) => a.boundAt.localeCompare(b.boundAt) || a.fingerprint.localeCompare(b.fingerprint));
}

// ── 同进程里的「这几台被解绑了」通知（见文件头）──────────────────────────────
type RevokedListener = (fingerprints: string[]) => void;
const listeners = new Set<RevokedListener>();

export function onBindingsRevoked(listener: RevokedListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notifyRevoked(fingerprints: string[]): void {
  for (const listener of listeners) {
    try { listener(fingerprints); } catch (error) { console.warn("[navi] Hub 解绑通知出错:", error); }
  }
}

/**
 * 停用账号时：名下每一台本机的隧道都当场断开。绑定留着，恢复账号后照常能连（activeBindingOf 只认没停用的）；访问代号
 * 换一个，本机下次连上时据此作废停用之前经 Hub 签发的预览凭证。
 */
export async function revokeTunnelsOf(userId: string): Promise<void> {
  await db.update(hubBindings).set({ accessEpoch: id() }).where(eq(hubBindings.userId, userId));
  const rows = await db.select({ fingerprint: hubBindings.fingerprint }).from(hubBindings).where(eq(hubBindings.userId, userId));
  if (rows.length) notifyRevoked(rows.map((row) => row.fingerprint));
}
