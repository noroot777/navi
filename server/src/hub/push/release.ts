// 不要了的发送凭证：告诉中转作废，没确认之前一直记着、接着办（docs/hub.md 17.6）。
//
// 删登记和记下这一笔在同一个事务里（store.ts），之后断网、重启都不会忘。中转认了，这一笔还留着：放弃过的凭证，这台 Hub 不再收。
// 「作废」和手机重新登记走的是两条路，谁先到说不准；同一份凭证不会再用第二回，晚到的作废就碰不到新的登记。
import { and, eq, isNotNull, lt, notInArray } from "drizzle-orm";
import { db } from "../../db/index.js";
import { hubPushReleases, type hubPushDevices } from "../../db/schema.js";
import { IS_PREVIEW_INSTANCE } from "../../preview-instance.js";
import { quietLog } from "./rate-window.js";
import { callRelay, explainRelay } from "./relay-client.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Device = Pick<typeof hubPushDevices.$inferSelect, "relay" | "token">;

/** 第 N 次没办成之后等多久；往后一直是最后那个数。 */
const RETRY_DELAYS_MS = [2_000, 10_000, 30_000, 2 * 60_000, 10 * 60_000, 60 * 60_000];
/** 中转自己也会在这么久以后清掉没人用的凭证（relay/store.ts IDLE_MS），那时手机手上的也早续不上了。 */
const KEEP_MS = 90 * 24 * 60 * 60_000;
const BATCH = 8;
const TIMEOUT_MS = 10_000;

/** 跟着删登记的那个事务一起记。直接发的没有凭证，跳过。提交以后要 `kickReleases`。 */
export async function releaseGrants(tx: Tx, rows: Device[]): Promise<void> {
  const at = Date.now();
  const mine = rows.flatMap(({ relay, token }) => relay ? [{ relay, grant: token, at, attempts: 0, dueAt: at }] : []);
  if (mine.length) await tx.insert(hubPushReleases).values(mine).onConflictDoNothing();
}

export async function wasReleased(tx: Tx, { relay, token }: Device): Promise<boolean> {
  return !!relay && (await tx.select({ at: hubPushReleases.at }).from(hubPushReleases).where(and(eq(hubPushReleases.relay, relay), eq(hubPushReleases.grant, token)))).length > 0;
}

const log = quietLog("Hub 推送");
let started = false;
let running = false;
let again = false;
let timer: ReturnType<typeof setTimeout> | null = null;

/** Hub 起来以后才办：命令行那个进程只记不办。 */
export function startReleases(): void {
  started = !IS_PREVIEW_INSTANCE;
  kickReleases();
}

export function kickReleases(): void {
  if (!started) return;
  again = true;
  if (running) return;
  running = true;
  void (async () => {
    try {
      while (again) {
        again = false;
        await work();
      }
    } catch (error) {
      log(`没能把不要的凭证告诉中转（${(error as Error).message}）`);
      wakeIn(60_000);
    } finally {
      running = false;
    }
  })();
}

function wakeIn(ms: number): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(kickReleases, ms);
  timer.unref();
}

async function work(): Promise<void> {
  await db.delete(hubPushReleases).where(lt(hubPushReleases.at, Date.now() - KEEP_MS));
  const tried: string[] = [];
  for (;;) {
    const due = await db.select().from(hubPushReleases)
      .where(and(lt(hubPushReleases.dueAt, Date.now() + 1), tried.length ? notInArray(hubPushReleases.grant, tried) : undefined)).orderBy(hubPushReleases.dueAt).limit(BATCH);
    if (!due.length) break;
    tried.push(...due.map((one) => one.grant));
    await Promise.all(due.map(async ({ relay, grant, attempts }) => {
      const outcome = await callRelay(relay, { op: "drop", grant }, { timeoutMs: TIMEOUT_MS });
      const mine = and(eq(hubPushReleases.relay, relay), eq(hubPushReleases.grant, grant));
      if (outcome.kind === "ok") return void await db.update(hubPushReleases).set({ dueAt: null }).where(mine);
      log(`没能把不要的凭证告诉中转，过一会儿再试：${explainRelay(outcome)}`);
      const wait = RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length - 1)]!;
      await db.update(hubPushReleases).set({ attempts: attempts + 1, dueAt: Date.now() + wait }).where(mine);
    }));
  }
  const next = (await db.select({ dueAt: hubPushReleases.dueAt }).from(hubPushReleases).where(isNotNull(hubPushReleases.dueAt)).orderBy(hubPushReleases.dueAt).limit(1)).at(0)?.dueAt;
  if (next != null) wakeIn(Math.max(next - Date.now(), 50));
}
