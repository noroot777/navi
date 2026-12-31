// 推送中转记的东西（docs/hub.md 17.6），表在 db/schema-hub-relay.ts：谁能给哪部手机发、停用了谁、用过的号、每天的数目。
import { createHash, randomBytes } from "node:crypto";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { PushEnvironment } from "@navi/shared/hub-push";
import type { RelayGrant, RelayRefusal, RelayUsage } from "@navi/shared/push-relay";
import { db } from "../../db/index.js";
import { hubRelayBans, hubRelayCounts, hubRelayGrants, hubRelayUsed } from "../../db/schema.js";
import { id } from "../../util.js";

export type GrantRow = typeof hubRelayGrants.$inferSelect;

const DAY_MS = 24 * 60 * 60_000;
/** 用过的号记多久：比一条通知能重试的时间长得多。 */
const USED_MS = DAY_MS;
/** 手机没来续、也没发成过一条，这么久就删。手机每周续一次。 */
const IDLE_MS = 90 * DAY_MS;
const COUNTS_DAYS = 30;
const USAGE_DAYS = 7;

const hashOf = (secret: string): string => createHash("sha256").update(secret).digest("hex");
const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

// ── 发送凭证 ──────────────────────────────────────────────────────────────────────────────────

/** 给出一份新的。这部手机原来那份（换 Hub 之前的）就此没了。 */
export async function issueGrant(input: { token: string; environment: PushEnvironment; hub: string }): Promise<RelayGrant> {
  const secret = randomBytes(32).toString("base64url");
  const row: GrantRow = { ...input, id: id(), secretHash: hashOf(secret), registeredAt: Date.now(), usedAt: 0 };
  await db.transaction(async (tx) => {
    await tx.delete(hubRelayGrants).where(eq(hubRelayGrants.token, input.token));
    await tx.insert(hubRelayGrants).values(row);
  }, { behavior: "immediate" });
  return { grant: row.id, secret };
}

const ownedBy = (grant: string, secret: string) => and(eq(hubRelayGrants.id, grant), eq(hubRelayGrants.secretHash, hashOf(secret)));

/** 手机来续：凭证、令牌、Hub 都还是那一份才算。 */
export async function renewGrant(input: { grant: string; secret: string; token: string; environment: PushEnvironment; hub: string }): Promise<boolean> {
  return (await db.update(hubRelayGrants).set({ registeredAt: Date.now() }).where(and(
    ownedBy(input.grant, input.secret), eq(hubRelayGrants.token, input.token), eq(hubRelayGrants.environment, input.environment), eq(hubRelayGrants.hub, input.hub),
  )).returning({ id: hubRelayGrants.id })).length > 0;
}

export async function revokeGrant(grant: string, secret: string): Promise<void> {
  await db.delete(hubRelayGrants).where(ownedBy(grant, secret));
}

/** 这台 Hub 手上的那一份。别的 Hub 拿着同一个号来，等于没有。 */
export async function grantFor(hub: string, grant: string): Promise<GrantRow | null> {
  return (await db.select().from(hubRelayGrants).where(and(eq(hubRelayGrants.id, grant), eq(hubRelayGrants.hub, hub)))).at(0) ?? null;
}

export async function dropGrant(hub: string, grant: string): Promise<void> {
  await db.delete(hubRelayGrants).where(and(eq(hubRelayGrants.id, grant), eq(hubRelayGrants.hub, hub)));
}

/** 苹果说这个令牌在 `at` 失效了。那之后手机又来续过的留着，回 false。 */
export async function dropDeadGrant(row: GrantRow, at: number | null): Promise<boolean> {
  return (await db.delete(hubRelayGrants).where(and(eq(hubRelayGrants.id, row.id), at === null ? eq(hubRelayGrants.registeredAt, row.registeredAt) : lt(hubRelayGrants.registeredAt, at + 1)))
    .returning({ id: hubRelayGrants.id })).length > 0;
}

export async function touchGrant(grant: string): Promise<void> {
  await db.update(hubRelayGrants).set({ usedAt: Date.now() }).where(eq(hubRelayGrants.id, grant));
}

// ── 用过的号 ──────────────────────────────────────────────────────────────────────────────────

const dropOldUsed = () => db.delete(hubRelayUsed).where(lt(hubRelayUsed.at, Date.now() - USED_MS));

/** 记下用过了。回 true = 头一回见。 */
export async function markUsed(scope: string, usedId: string): Promise<boolean> {
  await dropOldUsed();
  return (await db.insert(hubRelayUsed).values({ scope, id: usedId, at: Date.now() }).onConflictDoNothing().returning()).length > 0;
}

export async function wasUsed(scope: string, usedId: string): Promise<boolean> {
  return (await db.select({ id: hubRelayUsed.id }).from(hubRelayUsed).where(and(eq(hubRelayUsed.scope, scope), eq(hubRelayUsed.id, usedId)))).length > 0;
}

// ── 停用 ──────────────────────────────────────────────────────────────────────────────────────

export async function isBanned(hub: string): Promise<boolean> {
  return (await db.select().from(hubRelayBans).where(eq(hubRelayBans.hub, hub))).length > 0;
}

export async function setBanned(hub: string, banned: boolean): Promise<void> {
  if (banned) await db.insert(hubRelayBans).values({ hub, at: Date.now() }).onConflictDoNothing();
  else await db.delete(hubRelayBans).where(eq(hubRelayBans.hub, hub));
}

// ── 数目 ──────────────────────────────────────────────────────────────────────────────────────

/** `hub` 空串：说不出名字的来源合成一笔，谁都能造身份，一个一笔会把表撑大。 */
export async function countOutcome(hub: string, outcome: "sent" | RelayRefusal): Promise<void> {
  await db.insert(hubRelayCounts).values({ day: dayOf(Date.now()), hub, outcome, count: 1 })
    .onConflictDoUpdate({ target: [hubRelayCounts.day, hubRelayCounts.hub, hubRelayCounts.outcome], set: { count: sql`${hubRelayCounts.count} + 1` } });
}

const recentCounts = () => db.select().from(hubRelayCounts).where(gte(hubRelayCounts.day, dayOf(Date.now() - (USAGE_DAYS - 1) * DAY_MS)));

export async function relayTotals(): Promise<{ sent: number; failed: number }> {
  const totals = { sent: 0, failed: 0 };
  for (const { outcome, count } of await recentCounts()) totals[outcome === "sent" ? "sent" : "failed"] += count;
  return totals;
}

export async function relayUsage(): Promise<RelayUsage> {
  const hubs = new Map<string, RelayUsage["hubs"][number]>();
  const of = (fingerprint: string) => {
    const known = hubs.get(fingerprint) ?? { fingerprint, phones: 0, sent: 0, failed: 0, banned: false };
    hubs.set(fingerprint, known);
    return known;
  };
  const reasons = new Map<RelayRefusal, number>();
  for (const { hub, outcome, count } of await recentCounts()) {
    if (hub) of(hub)[outcome === "sent" ? "sent" : "failed"] += count;
    if (outcome !== "sent") reasons.set(outcome as RelayRefusal, (reasons.get(outcome as RelayRefusal) ?? 0) + count);
  }
  for (const { hub, phones } of await db.select({ hub: hubRelayGrants.hub, phones: sql<number>`count(*)` }).from(hubRelayGrants).groupBy(hubRelayGrants.hub)) of(hub).phones = phones;
  for (const { hub } of await db.select().from(hubRelayBans)) of(hub).banned = true;
  return {
    reasons: [...reasons].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count),
    hubs: [...hubs.values()].sort((a, b) => b.sent + b.failed - a.sent - a.failed || a.fingerprint.localeCompare(b.fingerprint)),
  };
}

export async function pruneRelay(): Promise<void> {
  await dropOldUsed();
  const idle = Date.now() - IDLE_MS;
  await db.delete(hubRelayGrants).where(and(lt(hubRelayGrants.registeredAt, idle), lt(hubRelayGrants.usedAt, idle)));
  await db.delete(hubRelayCounts).where(lt(hubRelayCounts.day, dayOf(Date.now() - COUNTS_DAYS * DAY_MS)));
}
