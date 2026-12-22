// 本机留账（docs/hub.md 6.6）：经 Hub 来的写操作（建任务、回复、验收、改设置、开终端）和被本机拒掉的请求，
// 各记一条「什么时候、经 Hub 的哪个账号、做了什么、结果如何」。机主在设置 → Hub 里看得到。
//
// 只记方法、路径和状态码，不记正文和查询串：留账是给人看「经 Hub 做过什么」，不是第二份数据。
import { desc, lt } from "drizzle-orm";
import type { HubAuditEntry } from "@navi/shared/hub";
import { db } from "../db/index.js";
import { hubLocalAudit } from "../db/schema.js";
import { id } from "../util.js";

/** 最多留这么多条（最新的）。每写这么多条清一次旧的。 */
const KEEP = 5_000;
const PRUNE_EVERY = 200;
let writes = 0;

export async function recordHubAudit(entry: Omit<HubAuditEntry, "at">): Promise<void> {
  await db.insert(hubLocalAudit).values({ id: id(), at: new Date().toISOString(), ...entry, path: entry.path.slice(0, 500) });
  if (++writes % PRUNE_EVERY !== 0) return;
  const cutoff = (await db.select({ at: hubLocalAudit.at }).from(hubLocalAudit).orderBy(desc(hubLocalAudit.at)).limit(1).offset(KEEP)).at(0);
  if (cutoff) await db.delete(hubLocalAudit).where(lt(hubLocalAudit.at, cutoff.at));
}

/** 留账写不进去不拦请求本身，只出声。 */
export function noteHubAudit(entry: Omit<HubAuditEntry, "at">): void {
  void recordHubAudit(entry).catch((error) => console.warn(`[navi] 经 Hub 的操作留账没写进去：${(error as Error).message}`));
}

export async function listHubAudit(limit: number): Promise<HubAuditEntry[]> {
  const rows = await db.select().from(hubLocalAudit).orderBy(desc(hubLocalAudit.at)).limit(Math.max(1, Math.min(limit, 1_000)));
  return rows.map(({ at, hubUser, method, path, status, denied }) => ({ at, hubUser, method, path, status, denied }));
}
