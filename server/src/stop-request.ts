// 「停止」的唯一裁决：这一下停住了什么，由这里答，任务写不写成 canceled 也只在这里写。
//
// 停一条任务有几种情形：有进程就杀；回合占着、进程还没起来就冻住那一次起跑；停没停已经封口的（runs.ts `closeStop`）
// 接不下；什么都没有、状态却还停在 running / queued 的直接落 canceled。以前各入口自己先写 canceled、再去看停不停得住，
// 写库等着的那一会儿里回合起来了、收完了，就成了「答应停下、实际照走」，还把它落好的状态盖掉。所以：
//  ① 先认下、再写状态。认的那一刻（读完状态之后）全同步：杀到、冻住、封口三者只会中一个。
//  ② canceled 只写给认下的那一轮：同一笔事务里核对回合没换、状态没变，对不上就不写。什么都没认下的（没有回合可停）
//    重新裁决，不拿刚才的判断去写现在的任务。
import { eq } from "drizzle-orm";
import type { TaskStatus } from "@navi/shared";
import { db } from "./db/index.js";
import { tasks } from "./db/schema.js";
import { freezeStartingTurn, isRunning, stopClosed, stopTask, turnIdentity, type TurnIdentity } from "./runs.js";
import { setTaskStatus } from "./status.js";
import { now } from "./util.js";

/** 接下了的都带着 `at`：认下的那一刻。 */
export type StopOutcome =
  /** 杀信号发给了活着的进程，状态由它自己的结算落。 */
  | { kind: "killed"; at: string }
  /** 这一轮已经在收尾、停没停定下来了：什么都没停住。 */
  | { kind: "closed" }
  /** 没有东西可停（包括这中间刚好收完了）。 */
  | { kind: "nothing"; status: TaskStatus | null }
  /** 冻住了一次正在进行的起跑。`landed` = canceled 是这里写的；否则那一轮已经自己落好了状态。 */
  | { kind: "starting"; at: string; seq: number; landed: boolean }
  /** 没有回合在跑（占着的不是回合的也算，`seq` 是它），状态停在半路，已经落成 canceled。 */
  | { kind: "idle"; at: string; seq: number | null; landed: true };

const LIVE: TaskStatus[] = ["running", "queued"];

/** 核对不上就靠它把状态那一笔整个撤掉。 */
export class StopMoved extends Error {}

async function writeCanceled(taskId: string, from: TaskStatus[], holds: () => boolean): Promise<boolean> {
  try {
    return await setTaskStatus(taskId, "canceled", {
      expectStatus: from, alsoInTx: async () => { if (!holds()) throw new StopMoved(); },
    });
  } catch (error) {
    if (error instanceof StopMoved) return false;
    throw error;
  }
}

/** 已经冻住的那一次起跑（`seq`）：把任务落成 canceled。它退出了、别的回合又占上了，就不写。 */
export const landStoppedStart = (taskId: string, seq: number, from: TaskStatus[] = LIVE): Promise<boolean> =>
  writeCanceled(taskId, from, () => (turnIdentity(taskId)?.seq ?? seq) === seq);

/** 没认下任何回合时，还是不是当初看到的那样：没有回合起来，占着的也还是那一位。 */
function stillIdle(taskId: string, held: TurnIdentity | null): boolean {
  const current = turnIdentity(taskId);
  if (stopClosed(taskId) || isRunning(taskId)) return false;
  return !current || (!!held && current.seq === held.seq && current.role === held.role); // 占位转正沿用原号，所以连身份一起比
}

/** 停一条任务。`from` = 哪些状态算停在半路、可以直接落 canceled。 */
export async function requestStop(taskId: string, from: TaskStatus[] = LIVE): Promise<StopOutcome> {
  let status: TaskStatus | null = null;
  // 重来只发生在「没有回合可停」而写库时变了样：每次都是真的有别的动作插了进来，几次之内必然落定。
  for (let attempt = 0; attempt < 5; attempt++) {
    status = ((await db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, taskId))).at(0)?.status ?? null) as TaskStatus | null;
    // ↓ 到认下为止全同步（文件头 ①）。
    const at = now();
    if (stopTask(taskId)) return { kind: "killed", at };
    if (stopClosed(taskId)) return { kind: "closed" };
    if (!status || !from.includes(status)) return { kind: "nothing", status };
    const held = turnIdentity(taskId);
    if (held && freezeStartingTurn(taskId, "canceled")) {
      return { kind: "starting", at, seq: held.seq, landed: await landStoppedStart(taskId, held.seq, from) };
    }
    if (await writeCanceled(taskId, from, () => stillIdle(taskId, held))) return { kind: "idle", at, seq: held?.seq ?? null, landed: true };
  }
  return { kind: "nothing", status };
}
