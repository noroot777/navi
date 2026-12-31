// 手机登记与待发队列（docs/hub.md 17.3、17.4）。表在 db/schema-hub-push.ts。
//
// 一份登记算不算数，每次用都现看（`liveDevicesOf`）：账号没停用，个人密钥还是登记时那一把。不靠「重置密钥时顺手删登记」：
// 重置有好几条路，命令行那条还在另一个进程里。停用另外当场删掉（`dropUserPush`），恢复账号以后要在手机上重新打开。
import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, lt, ne, notInArray } from "drizzle-orm";
import type { HubNotice, PushDeviceView, PushEnvironment } from "@navi/shared/hub-push";
import { db } from "../../db/index.js";
import { hubBindings, hubPushDevices, hubPushJobs, hubPushNonces, hubPushSeen, hubPushState, users } from "../../db/schema.js";
import { canSignIn } from "../../auth/store.js";
import { id, now } from "../../util.js";
import type { BindingRow } from "../bindings.js";

export type DeviceRow = typeof hubPushDevices.$inferSelect;
export type JobRow = typeof hubPushJobs.$inferSelect;

/** 一个账号最多留几部手机，再登记就挤掉最早的。 */
const MAX_DEVICES = 20;
/** 一个账号最多排多少条没发出去的（手机 × 通知）。 */
const MAX_JOBS = 200;
/** 收过的通知记多久：比通知的有效期（1 小时）长得多，过期的本来就不收。 */
const SEEN_MS = 24 * 60 * 60_000;
/** 一次性数记多久：时间戳只收前后 2 分钟，一份签名最多 4 分钟里还能用。 */
const NONCE_MS = 10 * 60_000;

/** 只存哈希的哈希：登记表里不留能拿去试密钥的东西。 */
export const keyTagOf = (user: { keyHash: string | null }): string => createHash("sha256").update(`push:${user.keyHash ?? ""}`).digest("hex");

export const deviceView = (row: DeviceRow): PushDeviceView => ({ id: row.id, name: row.name, environment: row.environment, registeredAt: row.registeredAt });

/** 此刻算数的登记，新的在前。对不上密钥的顺手删掉。 */
export async function liveDevicesOf(userId: string): Promise<DeviceRow[]> {
  const user = (await db.select().from(users).where(eq(users.id, userId))).at(0);
  const rows = await db.select().from(hubPushDevices).where(eq(hubPushDevices.userId, userId));
  const tag = user && canSignIn(user) ? keyTagOf(user) : null;
  const dead = rows.filter((row) => row.keyTag !== tag);
  for (const row of dead) await deleteDevice(row);
  return rows.filter((row) => !dead.includes(row)).sort((a, b) => b.registeredAt.localeCompare(a.registeredAt));
}

/** 只删读到的那一份：这中间同一部手机又登记了一次，新的留着。 */
export async function deleteDevice(row: DeviceRow): Promise<void> {
  await db.transaction(async (tx) => {
    const gone = await tx.delete(hubPushDevices).where(and(
      eq(hubPushDevices.id, row.id), eq(hubPushDevices.token, row.token), eq(hubPushDevices.userId, row.userId),
      eq(hubPushDevices.keyTag, row.keyTag), eq(hubPushDevices.registeredAt, row.registeredAt),
    )).returning();
    if (gone.length) await tx.delete(hubPushJobs).where(eq(hubPushJobs.deviceId, row.id));
  });
}

/**
 * 登记或更新一部手机。`keyHash`：调用方开始处理这个请求时账号的密钥，写入那一刻变了就不收（回 null）—— 不然密钥刚重置，
 * 拿旧密钥登录的手机还能抢着登记上。令牌原来登记在别人名下、或者同一个人的另一份上：都并成这一份，别人那份排着的一起删。
 */
export async function registerDevice(input: {
  userId: string; keyHash: string | null; token: string; environment: PushEnvironment; name: string; replaces: string | null;
}): Promise<DeviceRow | null> {
  return db.transaction(async (tx) => {
    const user = (await tx.select().from(users).where(eq(users.id, input.userId))).at(0);
    if (!user || !canSignIn(user) || user.keyHash !== input.keyHash) return null;
    const sameToken = (await tx.select().from(hubPushDevices).where(eq(hubPushDevices.token, input.token))).at(0);
    const previous = input.replaces
      ? (await tx.select().from(hubPushDevices).where(and(eq(hubPushDevices.id, input.replaces), eq(hubPushDevices.userId, input.userId)))).at(0) : undefined;
    const keep = previous ?? (sameToken?.userId === input.userId ? sameToken : undefined);
    if (sameToken && sameToken.id !== keep?.id) {
      await tx.delete(hubPushDevices).where(eq(hubPushDevices.id, sameToken.id));
      await tx.delete(hubPushJobs).where(eq(hubPushJobs.deviceId, sameToken.id));
    }
    const row: DeviceRow = {
      id: keep?.id ?? id(), userId: input.userId, token: input.token, environment: input.environment, name: input.name,
      keyTag: keyTagOf(user), registeredAt: now(),
    };
    await tx.insert(hubPushDevices).values(row).onConflictDoUpdate({ target: hubPushDevices.id, set: row });
    const mine = (await tx.select().from(hubPushDevices).where(eq(hubPushDevices.userId, input.userId)))
      .sort((a, b) => b.registeredAt.localeCompare(a.registeredAt));
    const extra = mine.filter((one) => one.id !== row.id).slice(MAX_DEVICES - 1).map((one) => one.id);
    if (extra.length) {
      await tx.delete(hubPushDevices).where(inArray(hubPushDevices.id, extra));
      await tx.delete(hubPushJobs).where(inArray(hubPushJobs.deviceId, extra));
    }
    return row;
  }, { behavior: "immediate" });
}

/** 注销。不是自己的、已经不在的都当成了：手机关通知不该因为它早就没了而报错。 */
export async function unregisterDevice(userId: string, deviceId: string): Promise<void> {
  const row = (await db.delete(hubPushDevices).where(and(eq(hubPushDevices.id, deviceId), eq(hubPushDevices.userId, userId))).returning()).at(0);
  if (row) await db.delete(hubPushJobs).where(eq(hubPushJobs.deviceId, row.id));
}

/** 停用账号：登记和排着的一起没。 */
export async function dropUserPush(userId: string): Promise<void> {
  await db.delete(hubPushDevices).where(eq(hubPushDevices.userId, userId));
  await db.delete(hubPushJobs).where(eq(hubPushJobs.userId, userId));
}

/** 解绑、换绑：这几台机器排着的不发了。 */
export async function dropMachineJobs(fingerprints: string[]): Promise<void> {
  if (fingerprints.length) await db.delete(hubPushJobs).where(inArray(hubPushJobs.fingerprint, fingerprints));
}

/** 这个一次性数头一回见。 */
export async function claimNonce(fingerprint: string, nonce: string): Promise<boolean> {
  await db.delete(hubPushNonces).where(lt(hubPushNonces.at, Date.now() - NONCE_MS));
  return (await db.insert(hubPushNonces).values({ fingerprint, nonce, at: Date.now() }).onConflictDoNothing().returning()).length > 0;
}

/**
 * 记下收过了，同一个事务里排上每部手机各一行。已经收过的跳过；`late`（过了期的）、`allow` 说超了频率的、排满了的，只记收过、
 * 不排。`dropped`：因为频率或排满没排上的有几条。
 */
export async function enqueueNotices(input: {
  fingerprint: string; bindingId: string; userId: string; devices: DeviceRow[]; allow: () => boolean;
  notices: { notice: HubNotice; expiresAt: number; late: boolean }[];
}): Promise<{ queued: number; dropped: number }> {
  return db.transaction(async (tx) => {
    await tx.delete(hubPushSeen).where(lt(hubPushSeen.at, Date.now() - SEEN_MS));
    let room = MAX_JOBS - (await tx.select({ id: hubPushJobs.id }).from(hubPushJobs).where(eq(hubPushJobs.userId, input.userId))).length;
    let queued = 0;
    let dropped = 0;
    for (const { notice, expiresAt, late } of input.notices) {
      const fresh = await tx.insert(hubPushSeen).values({ fingerprint: input.fingerprint, noticeId: notice.id, at: Date.now() }).onConflictDoNothing().returning();
      if (!fresh.length || late) continue;
      if (!input.allow()) {
        dropped++;
        continue;
      }
      for (const device of input.devices) {
        if (room <= 0) {
          dropped++;
          continue;
        }
        room--;
        queued++;
        await tx.insert(hubPushJobs).values({
          id: randomUUID(), noticeId: notice.id, userId: input.userId, deviceId: device.id, fingerprint: input.fingerprint, bindingId: input.bindingId, keyTag: device.keyTag,
          notice: JSON.stringify(notice), attempts: 0, dueAt: Date.now(), expiresAt,
        });
      }
    }
    return { queued, dropped };
  }, { behavior: "immediate" });
}

/** 到点该发的一条：每个账号同时只占几条，占满的账号和正在发的跳过。 */
export async function nextDueJob(inflight: string[], busyUsers: string[]): Promise<JobRow | null> {
  return (await db.select().from(hubPushJobs).where(and(
    lt(hubPushJobs.dueAt, Date.now() + 1),
    inflight.length ? notInArray(hubPushJobs.id, inflight) : undefined,
    busyUsers.length ? notInArray(hubPushJobs.userId, busyUsers) : undefined,
  )).orderBy(asc(hubPushJobs.dueAt)).limit(1)).at(0) ?? null;
}

/** 没在发的里面，下一条最早什么时候到点。 */
export async function nextDueAt(inflight: string[]): Promise<number | null> {
  return (await db.select({ dueAt: hubPushJobs.dueAt }).from(hubPushJobs)
    .where(inflight.length ? notInArray(hubPushJobs.id, inflight) : undefined).orderBy(asc(hubPushJobs.dueAt)).limit(1)).at(0)?.dueAt ?? null;
}

/** 登记此刻还算不算数，账号和它一起读出来核。 */
const holds = (user: typeof users.$inferSelect, device: DeviceRow): boolean => canSignIn(user) && device.keyTag === keyTagOf(user);

/**
 * 这一条此刻还该不该发，发给哪份登记。只有**一条语句**：分几次读的话，读完绑定再读登记的那一会儿解绑了，两边拼起来还是
 * 「该发」。认的是排上那一刻的授权：这一行还排着、那台机器还是那一条绑定、账号没停用、个人密钥没换过、那份登记还在。
 */
export async function jobStands(jobId: string): Promise<{ binding: BindingRow; device: DeviceRow } | null> {
  const row = (await db.select({ job: hubPushJobs, binding: hubBindings, device: hubPushDevices, user: users }).from(hubPushJobs)
    .innerJoin(hubBindings, and(eq(hubBindings.id, hubPushJobs.bindingId), eq(hubBindings.fingerprint, hubPushJobs.fingerprint), eq(hubBindings.userId, hubPushJobs.userId)))
    .innerJoin(hubPushDevices, and(eq(hubPushDevices.id, hubPushJobs.deviceId), eq(hubPushDevices.userId, hubPushJobs.userId), eq(hubPushDevices.keyTag, hubPushJobs.keyTag)))
    .innerJoin(users, eq(users.id, hubPushJobs.userId))
    .where(eq(hubPushJobs.id, jobId))).at(0);
  return row && Date.now() < row.job.expiresAt && holds(row.user, row.device) ? { binding: row.binding, device: row.device } : null;
}

/** 我名下的这一部，登记此刻算数才给。 */
export async function liveDevice(userId: string, deviceId: string): Promise<DeviceRow | null> {
  const row = (await db.select({ device: hubPushDevices, user: users }).from(hubPushDevices).innerJoin(users, eq(users.id, hubPushDevices.userId))
    .where(and(eq(hubPushDevices.id, deviceId), eq(hubPushDevices.userId, userId)))).at(0);
  return row && holds(row.user, row.device) ? row.device : null;
}

export async function finishJob(jobId: string): Promise<void> {
  await db.delete(hubPushJobs).where(eq(hubPushJobs.id, jobId));
}

export async function postponeJob(jobId: string, attempts: number, dueAt: number): Promise<void> {
  await db.update(hubPushJobs).set({ attempts, dueAt }).where(eq(hubPushJobs.id, jobId));
}

export async function dropAllJobs(): Promise<void> {
  await db.delete(hubPushJobs);
}

export async function dropExpiredJobs(): Promise<void> {
  await db.delete(hubPushJobs).where(lt(hubPushJobs.expiresAt, Date.now()));
}

// ── 苹果不认密钥 ───────────────────────────────────────────────────────────────────────────────

/** `keyVersion`：说的是哪一把（key.ts `updatedAt`），换了密钥这条自然不算数。 */
export type KeyProblem = { keyVersion: string; environment: PushEnvironment; reason: string; text: string };

export async function readKeyProblem(keyVersion: string): Promise<KeyProblem | null> {
  const row = (await db.select().from(hubPushState).where(eq(hubPushState.key, "problem"))).at(0);
  if (!row) return null;
  const problem = JSON.parse(row.value) as KeyProblem;
  return problem.keyVersion === keyVersion ? problem : null;
}

export async function noteKeyProblem(problem: KeyProblem): Promise<void> {
  const value = JSON.stringify(problem);
  await db.insert(hubPushState).values({ key: "problem", value }).onConflictDoUpdate({ target: hubPushState.key, set: { value }, setWhere: ne(hubPushState.value, value) });
}

/** 在这个环境发成了一条：之前在这个环境上说的不算了。 */
export async function clearKeyProblem(keyVersion: string, environment: PushEnvironment): Promise<void> {
  const problem = await readKeyProblem(keyVersion);
  if (problem && (problem.environment === environment || problem.reason !== "BadEnvironmentKeyIdInToken")) {
    await db.delete(hubPushState).where(eq(hubPushState.key, "problem"));
  }
}
