// 一轮发言起跑时，除了「起 CLI」还要对上的三件事，按先后：
//   hold      起跑前最后一次按持久事实问「还准不准起」（没人点、系统自己起的才带）；非 null = 不起，这一场照它落位；
//   begun     CLI 起来了；
//   delivered 讨论者**收下了**这一轮的输入（这一轮带着人说的话才问）。
// 后两件不是一回事：`run()` 返回只证明进程在，codex 的输入是之后才走协议送出去的，可能被明确拒收，也可能说不上来
// （三档见 turn-input-acceptance.ts，待发送消息同一份回执）。人说的那句话只有到了 delivered 才算谈过。
import type { InputAcceptance, RunHandle } from "../executors/types.js";
import { CanceledRun, isCanceling, markStopped, takeStartFreeze, type StopSettle } from "../runs.js";
import { awaitTurnInput, logTurnInputAcceptance, settleLateTurnInput } from "../turn-input-acceptance.js";

export interface TurnLaunch {
  hold?: () => Promise<StopSettle | null>;
  /** 抛错 = 这一轮按失败收，进程一并收掉（delivered 同）。 */
  begun?: () => Promise<void>;
  /** 只在确认收下时调，至多做成一次。 */
  delivered?: () => Promise<void>;
}

/**
 * 这一场此刻被停了没有：停了就抛，收场照停的那一下落位（index.ts failDuet）。**同步**：CLI 起跑、开门、收口这几步都不能在
 * 问完之后再隔一个 await，那期间按下的停就漏过去了。`held` = 刚查回来的持久事实（没人点的起跑才查）。
 * 停在两轮之间没有进程可杀，留下的只有起跑撤回标记；转成停止标记再抛，并行的另一位也认得到，撤回的是这一场。
 */
export function refuseIfStopped(taskId: string, held: StopSettle | null = null): void {
  const freeze = takeStartFreeze(taskId) ?? held;
  if (freeze) markStopped(taskId, freeze);
  if (isCanceling(taskId)) throw new CanceledRun();
}

/** 一轮说完仍没确认收下：写进那一轮的提示里，刷新后也看得见那句话没丢。 */
export const NOT_DELIVERED_NOTE = "没能确认讨论者收到了你刚才说的那句话，它还留着：重试，或者再说一句，都会一起送过去。";

/**
 * 有界地等这一轮的回执，收下了就做 `delivered`；拒收、说不上来都不做，迟到的确认到了再补。
 * 等在消费输出之前：人的那句话要排在这一轮发言的开始行前面。交回来的是「此刻算不算收下了」这一问（结论会迟到）。
 */
export async function confirmDelivery(taskId: string, handle: Pick<RunHandle, "inputAccepted">, delivered: () => Promise<void>): Promise<() => boolean> {
  let done = false;
  const settle = async (acceptance: InputAcceptance) => {
    if (acceptance !== "accepted" || done) return;
    await delivered();
    done = true;
  };
  const acceptance = await awaitTurnInput(handle);
  logTurnInputAcceptance(acceptance, `讨论 ${taskId}`);
  await settle(acceptance);
  if (acceptance === "unknown") settleLateTurnInput(handle, `讨论 ${taskId}`, settle);
  return () => done;
}
