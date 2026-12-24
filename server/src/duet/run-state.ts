// 一场讨论占锁、进场、往下走、收场时的状态。几条不变量：
//   · 状态和这一场的边界（record.ts DuetRun）同一笔落：落不下就起不来、收不了；
//   · 被停了没有，不只在起 CLI 时问（turn.ts）：接着谈可能一个 CLI 都不起就走到开门、收口，那几步写状态的同一个事务里也问，
//     查完之后才按下的停同样把这一步撤掉；
//   · 还没真的开工就被暂停撤回的，放回起跑前的等待状态。
import { eq } from "drizzle-orm";
import type { TaskStatus } from "@navi/shared";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { queueItems, tasks } from "../db/schema.js";
import { isAcceptingTask } from "../acceptance-lock.js";
import { oweHeldStart } from "../dispatch-hold-owed.js";
import { CanceledRun, claimOwnTurnWhenReady as claimOwnTurn, reclaimTurn, releaseTurn, takeStartFreeze, takeStopped } from "../runs.js";
import type { TurnIdentity } from "../runs.js";
import { setTaskStatus } from "../status.js";
import { publishTaskUpdated } from "../task-store.js";
import { freezeFacts, startGuard, type StartOrigin } from "../turn-freeze.js";
import { oweQueueAdvance } from "../turn-release.js";
import { lastOpenedGateVersion } from "./gate-version.js";
import { refuseIfStopped, type TurnLaunch } from "./launch.js";
import { noteResumeHold, noteTurnTaken, pendingGateNote } from "./pending-note.js";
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
    noteTurnTaken(taskId);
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

/** 起跑之前的样子。`gate` = 停在门上的，那扇门是第几版。 */
export interface Before { status: TaskStatus; startedAt: string | null; endedAt: string | null; run: DuetRun | null; gate: number }

export async function before(taskId: string): Promise<Before> {
  const row = (await db.select({ status: tasks.status, startedAt: tasks.startedAt, endedAt: tasks.endedAt }).from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!row) throw new Error("任务已删除");
  const status = row.status as TaskStatus;
  return { ...row, status, run: await currentRun(taskId), gate: status === "awaiting_review" ? await lastOpenedGateVersion(taskId) : 0 };
}

/** 进场。`run` = 这一场的边界（新开的，或者收口之后又重新谈起来的）；不带 = 还是原来那一场，边界不动。 */
export async function enterRun(taskId: string, run?: DuetRun): Promise<void> {
  if (!await setTaskStatus(taskId, "running", run ? { alsoInTx: storeRun(taskId, run) } : undefined)) throw new CanceledRun();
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
export async function cancelRun(taskId: string): Promise<void> {
  await setTaskStatus(taskId, "canceled", { alsoInTx: storeRun(taskId, await ended(taskId)) });
}

/**
 * 一步都没开工就被暂停撤回：当没起过。本来就在等的（没开始、停着、等人裁决）放回原处；重试、重跑、占着队列执行位这些，
 * 起跑前的状态不是在等，照有没有停下处可接落成已暂停或待办。门号已经发给下一扇门的（没开成）也不放回门上：人手里那扇
 * 对不上号，点不动。
 */
async function putBack(taskId: string, was: Before): Promise<void> {
  const waiting = was.status === "backlog" || was.status === "paused"
    || (was.status === "awaiting_review" && await lastOpenedGateVersion(taskId) === was.gate);
  const status = waiting ? was.status : hasStopPoint(readRecord(taskId, was.run), !!await pendingGateNote(taskId)) ? "paused" : "backlog";
  await setTaskStatus(taskId, status, {
    alsoInTx: async (tx) => {
      await tx.update(tasks).set({ startedAt: was.startedAt, endedAt: was.endedAt, duetRun: was.run && JSON.stringify(was.run) }).where(eq(tasks.id, taskId));
    },
  });
  await publishTaskUpdated(taskId);
  // 停了又马上放开的，放开那一下它还占着回合、没轮上：放锁时再推一次队列。还按着的推了也不起。
  const seat = (await db.select({ queueId: queueItems.queueId }).from(queueItems).where(eq(queueItems.taskId, taskId))).at(0);
  if (seat && status !== "awaiting_review") oweQueueAdvance(taskId, seat.queueId);
}

const SETTLE_RETRY_MS = [200, 1000];

/**
 * 没走到头的收场。被停的照停的那一下落位:暂停 → paused(排在原位,继续时从这儿接着谈),取消 → canceled(这一场到此为止)。
 * `untouched` = 还没开工的,起跑前是什么样。状态要在放掉回合锁之前落定:晚到的这一笔会盖掉紧接着「继续」起来的那一轮。
 * 落不进库就占着锁再试两次;还不行,状态和边界都停在「没收场」,重启对账接手。
 */
export async function failDuet(taskId: string, err: unknown, untouched?: Before | null): Promise<void> {
  const stopped = takeStopped(taskId) ?? takeStartFreeze(taskId);
  const settle = async () => {
    if (stopped === "paused") return untouched ? await putBack(taskId, untouched) : void await setTaskStatus(taskId, "paused");
    if (stopped || err instanceof CanceledRun) return await cancelRun(taskId);
    await setTaskStatus(taskId, "failed");
  };
  if (!stopped && !(err instanceof CanceledRun)) {
    bus.publish({
      type: "agent.event", taskId, sessionId: "", role: "voiceA",
      event: { kind: "error", message: String(err instanceof Error ? err.message : err) },
    });
  }
  for (const wait of [...SETTLE_RETRY_MS, null]) {
    try {
      return await settle();
    } catch (error) {
      console.error(`[navi] 讨论 ${taskId} 的收场状态没落进库:`, error);
      if (wait !== null) await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}
