// 一场讨论占锁、进场、往下走、收场时的状态。几条不变量：
//   · 状态和这一场的边界（record.ts DuetRun）同一笔落：落不下就起不来、收不了；
//   · 被停了没有，不只在起 CLI 时问（turn.ts）：接着谈可能一个 CLI 都不起就走到开门、收口，那几步写状态的同一个事务里也问，
//     查完之后才按下的停同样把这一步撤掉；
//   · 还没真的开工就被暂停撤回的，放回起跑前的等待状态；
//   · 没走到头的只从 failDuet 一处收场：写不进库会重试，期间人还能再按停，每一次都照那一刻的停法、那一刻的状态落。
import { eq } from "drizzle-orm";
import type { TaskStatus } from "@navi/shared";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { queueItems, tasks } from "../db/schema.js";
import { isAcceptingTask } from "../acceptance-lock.js";
import { oweHeldStart } from "../dispatch-hold-owed.js";
import { CanceledRun, claimOwnTurnWhenReady as claimOwnTurn, reclaimTurn, releaseTurn, takeStartFreeze, takeStopped, turnIdentity } from "../runs.js";
import type { StopSettle, TurnIdentity } from "../runs.js";
import { setTaskStatus, type StatusTxWriter } from "../status.js";
import { publishTaskUpdated } from "../task-store.js";
import { freezeFacts, startGuard, type StartOrigin } from "../turn-freeze.js";
import { oweQueueAdvance } from "../turn-release.js";
import { lastOpenedGateVersion } from "./gate-version.js";
import { refuseIfStopped, type TurnLaunch } from "./launch.js";
import { endAsking, noteResumeHold, noteStarted, pendingGateNote } from "./pending-note.js";
import { currentRun, hasStopPoint, readRecord, storeRun, type DuetRun } from "./record.js";

// duet 的所有权与 single 共用 runs.ts 那把单飞锁。这里原来是个模块内的 `running`
// Set:调用方看不见它,于是 /run、/fire、/retry、scheduler 都能声称「已启动」而第二次
// 调用在函数入口静默返回(审查实测:双并发 retry 双双 202);验收锁也挡不住 duet,验收
// 正在合并/清理 worktree 时 loadBase/taskWorkspace 还能与它并发跑。
//   turnHeld  = 入口在最后一个 await 之后已原子占位(并已镜像检查过验收锁),这里接管;
//   自己占    = 占不到 → 确有回合在跑;占到后再镜像检查验收锁,撞上就退位。
// 返回**取得的那把锁的身份**:null = 一步都没跑,调用方据此回 409 / 不消费调度班次。
// 身份要一路带到 finally 的释放点 —— 按任务 id 还锁会撤掉人工放开之后那一轮的互斥
// (本轮审查 F1,理由在 turn-lock.ts 的 `endOwnTurn`)。
// `automatic` = 没有人点、系统自己接着谈的(补谈收下的意见):占到锁之后再认一次停没停、按没按住;
// `seated` = 它为这次起跑占着队列的执行位(状态是 queued)。
export async function acquireDuetTurn(taskId: string, turnHeld?: TurnIdentity | null, automatic: { seated: boolean } | null = null): Promise<TurnIdentity | null> {
  const turn = turnHeld ? reclaimTurn(taskId, turnHeld, "duet") : await claimOwnTurn(taskId, "duet");
  if (!turn) return null;
  try {
    const task = (await db.select({ archived: tasks.archived }).from(tasks).where(eq(tasks.id, taskId))).at(0);
    if (task?.archived || (automatic && await noteResumeHold(taskId, automatic.seated)) || isAcceptingTask(taskId)) {
      releaseTurn(taskId, turn);
      return null;
    }
    return turn;
  } catch (error) {
    releaseTurn(taskId, turn);
    throw error;
  }
}

/**
 * 没人点的起跑（定时、队列、分组继续、接着跑、智能体调 run_task）：真的开工之前按持久事实再认一次停没停，
 * 查多少照来源定（turn-freeze.ts startGuard）；「名下全部停下」拦下的记一笔欠账。人点的不查。
 */
export function holdOf(taskId: string, origin: StartOrigin): TurnLaunch["hold"] {
  const guard = startGuard(origin);
  if (!guard) return undefined;
  return async () => {
    const freeze = await freezeFacts(taskId, guard);
    if (freeze?.source === "dispatch-hold") await oweHeldStart(taskId, freeze.byTaskId);
    return freeze?.settle ?? null;
  };
}

/**
 * 这一次起跑：之前是什么样（`gate` = 停在门上的，那扇门是第几版），和它自己走到了哪一步 —— `entered` 状态已经是它写的，
 * `begun` 真的开工了（不再放回起跑前）。
 */
export interface Attempt {
  turn: TurnIdentity; entered: boolean; begun: boolean;
  status: TaskStatus; startedAt: string | null; endedAt: string | null; run: DuetRun | null; gate: number;
}

export async function beginAttempt(taskId: string, turn: TurnIdentity): Promise<Attempt> {
  const row = (await db.select({ status: tasks.status, startedAt: tasks.startedAt, endedAt: tasks.endedAt }).from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!row) throw new Error("任务已删除");
  const status = row.status as TaskStatus;
  return {
    ...row, status, turn, entered: false, begun: false,
    run: await currentRun(taskId), gate: status === "awaiting_review" ? await lastOpenedGateVersion(taskId) : 0,
  };
}

/** 这一次起跑之后按的停止，会当场把状态写成已取消：进场不盖过去。 */
const NOT_CANCELED: TaskStatus[] = ["backlog", "queued", "paused", "running", "awaiting_review", "done", "failed"];

/** 进场。`run` = 这一场的边界（新开的，或者收口之后又重新谈起来的）；不带 = 还是原来那一场，边界不动。 */
export async function enterRun(taskId: string, attempt: Attempt, run?: DuetRun): Promise<void> {
  const entered = await setTaskStatus(taskId, "running", {
    ...(attempt.status === "canceled" ? {} : { expectStatus: NOT_CANCELED }), ...(run ? { alsoInTx: storeRun(taskId, run) } : {}),
  });
  if (!entered) throw new CanceledRun();
  attempt.entered = true;
}

/** 从在跑走到开门、完成：被停了、或者状态已经被别人改走（停止直接落了已取消），这一步就不作数。`decided` = 人刚放行，不再问停。 */
async function moveOn(taskId: string, status: "awaiting_review" | "done", from: TaskStatus, run?: DuetRun, decided = false): Promise<void> {
  const moved = await setTaskStatus(taskId, status, {
    completion: status === "done", expectStatus: from,
    alsoInTx: async (tx) => {
      if (!decided) refuseIfStopped(taskId); // 抛出去整笔回滚
      if (run) await storeRun(taskId, run)(tx);
    },
  });
  if (!moved) throw new CanceledRun();
}

export async function openGate(taskId: string): Promise<void> {
  await moveOn(taskId, "awaiting_review", "running");
  refuseIfStopped(taskId); // 状态落库之后、门登记之前按的
}

/** 这一场到此为止。再起就是新的一场，不从这儿接（record.ts）。 */
const ended = async (taskId: string): Promise<DuetRun> => ({ ...await currentRun(taskId) ?? { from: 0, since: null }, ended: true });

/** 谈完了。 */
export async function completeRun(taskId: string, opts: { from?: TaskStatus; decided?: boolean } = {}): Promise<void> {
  await moveOn(taskId, "done", opts.from ?? "running", await ended(taskId), opts.decided);
}

/** 被取消、打回。 */
export async function cancelRun(taskId: string, still?: () => void): Promise<void> {
  const run = await ended(taskId);
  await setTaskStatus(taskId, "canceled", { alsoInTx: async (tx) => { still?.(); await storeRun(taskId, run)(tx); } });
}

/**
 * 一步都没开工就被暂停撤回：当没起过。本来就在等的（没开始、停着、等人裁决）放回原处；重试、重跑、占着队列执行位这些，
 * 起跑前的状态不是在等，照有没有停下处可接落成已暂停或待办。门号已经发给下一扇门的（没开成）也不放回门上：人手里那扇
 * 对不上号，点不动。
 */
async function putBack(taskId: string, was: Attempt, land: Land): Promise<void> {
  const waiting = was.status === "backlog" || was.status === "paused"
    || (was.status === "awaiting_review" && await lastOpenedGateVersion(taskId) === was.gate);
  const status = waiting ? was.status : hasStopPoint(readRecord(taskId, was.run), !!await pendingGateNote(taskId)) ? "paused" : "backlog";
  await land(status, async (tx) => {
    await tx.update(tasks).set({ startedAt: was.startedAt, endedAt: was.endedAt, duetRun: was.run && JSON.stringify(was.run) }).where(eq(tasks.id, taskId));
  });
  await publishTaskUpdated(taskId);
  // 停了又马上放开的，放开那一下它还占着回合、没轮上：放锁时再推一次队列。还按着的推了也不起。
  const seat = (await db.select({ queueId: queueItems.queueId }).from(queueItems).where(eq(queueItems.taskId, taskId))).at(0);
  if (seat && status !== "awaiting_review") oweQueueAdvance(taskId, seat.queueId);
}

/** 有一位这一轮没说成。原因已经写在讨论记录那一行上，收场时不再报一遍。 */
export class FailedTurn extends Error {}

type Land = (status: TaskStatus, also?: (tx: StatusTxWriter) => Promise<void>) => Promise<void>;
/** 正要写的时候发现停法变了：这一笔撤掉，照新的重来。 */
class Superseded extends Error {}
/** 回合已经不是这一次的了（人工放开之后别人占上）：状态归后来的那一位，一个字都不写。 */
class LostTurn extends Error {}

const SETTLE_RETRY_MS = [200, 1000];

/**
 * 没走到头的收场。被停的照停的那一下落位:暂停 → paused(排在原位,继续时从这儿接着谈;还没开工的放回起跑前,putBack),
 * 取消 → canceled(这一场到此为止)。状态要在放掉回合锁之前落定:晚到的这一笔会盖掉紧接着「继续」起来的那一轮。
 * 落不进库就占着锁再试两次;还不行,状态和边界都停在「没收场」,重启对账接手。
 *
 * 等着重试的时候人还能再按停,而停止按钮会当场把状态写成已取消、答应下来。所以每一次写都重新认:停法以最新的为准(取消压过
 * 暂停,不回头),事务里再核一遍;状态只从这一次起跑自己留下的那几种往下走,不是了就是别人改过。
 *
 * 人说的那句还没送到的,一轮收了就等用户定(pending-note.ts endAsking);先记它再落位,进程断在两笔之间,开机也不会自己去问。
 * 还没开工就被暂停撤回的不算收过一轮。`unsaid` = 这一次就是来谈那句话的:没进场就失败,已经收口的那一场重新算没谈完(重试
 * 接着谈它,不从头再谈一场);`tell` = 没人点、也没有哪一行发言可看,失败前留一行。
 */
export async function failDuet(taskId: string, err: unknown, turn: TurnIdentity, was: Attempt | null, unsaid?: { tell?: () => Promise<void> }): Promise<void> {
  let stopped: StopSettle | null = null;
  const heed = () => {
    const pressed = takeStopped(taskId) ?? takeStartFreeze(taskId);
    if (pressed && stopped !== "canceled") stopped = pressed;
    return stopped;
  };
  // 没进场的:起跑前那一种,排着的被暂停会退回待办,进场那一笔也可能写成了才抛。连起跑前都没读到的,只避开已取消。
  const from: TaskStatus[] = !was ? NOT_CANCELED
    : was.entered ? ["running", "awaiting_review"] : [was.status, "backlog", "running"];
  const settle = async (stop: StopSettle | null) => {
    const still = () => {
      if (turnIdentity(taskId)?.seq !== turn.seq) throw new LostTurn();
      if (heed() !== stop) throw new Superseded();
    };
    // 停止按钮先写状态、后留标记:标记还没到,状态已经说明了。
    const heedStatus = async () => {
      const now = (await db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId))).at(0)?.status;
      if (now === "canceled") { stopped = "canceled"; throw new Superseded(); }
    };
    const land: Land = async (status, also) => {
      if (await setTaskStatus(taskId, status, { expectStatus: from, alsoInTx: async (tx) => { still(); await also?.(tx); } })) return;
      await heedStatus(); // 别的不合就是这一笔上次其实写进去了
    };
    if (stop === "paused" && was && !was.begun) return putBack(taskId, was, land);
    still();
    await endAsking(taskId);
    if (stop === "canceled" || (!stop && err instanceof CanceledRun)) return cancelRun(taskId, still);
    if (stop === "paused") return land("paused");
    if (unsaid?.tell && !was?.begun) {
      await heedStatus();
      await unsaid.tell().catch((error) => console.error(`[navi] 讨论 ${taskId} 没能接着谈,那一行也没写成:`, error));
      unsaid.tell = undefined;
    }
    const closed = unsaid && !was?.entered && was?.run?.ended ? was.run : null;
    await land("failed", closed ? storeRun(taskId, { ...closed, ended: false }) : undefined);
    noteStarted(taskId); // 没起来也是一次了结:等人重试,不由巡检反复再起
  };
  if (!heed() && !(err instanceof CanceledRun) && !(err instanceof FailedTurn)) {
    bus.publish({
      type: "agent.event", taskId, sessionId: "", role: "voiceA",
      event: { kind: "error", message: String(err instanceof Error ? err.message : err) },
    });
  }
  const waits = [...SETTLE_RETRY_MS];
  while (true) {
    const stop = heed();
    try {
      await settle(stop);
      if (heed() === stop) return; // 写完、放锁之前又按了停的,再照它落一次
    } catch (error) {
      if (error instanceof Superseded) continue;
      if (error instanceof LostTurn) return console.warn(`[navi] 讨论 ${taskId} 的回合已经换了人，这一次不再收场`);
      console.error(`[navi] 讨论 ${taskId} 的收场状态没落进库:`, error);
      const wait = waits.shift();
      if (wait === undefined) return;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}
