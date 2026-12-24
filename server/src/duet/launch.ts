// 一轮发言起跑时，除了「起 CLI」还要对上的四件事，按先后：
//   asking    马上要拿人说的那句话去问了：先留个记号，进程死在回执落下之前时，重启后认得出「说不清问没问到」；
//   hold      起跑前最后一次按持久事实问「还准不准起」（没人点、系统自己接着谈的才带）；非 null = 不起；
//   begun     CLI 起来了；
//   delivered 讨论者**收下了**这一轮的输入。
// begun 和 delivered 不是一回事：`run()` 返回只证明进程在，codex 的输入是之后才走协议送出去的，可能被明确拒收，也可能说不上来
// （三档见 turn-input-acceptance.ts，待发送消息同一份回执）。人说的那句话只有到了 delivered 才算谈过。
import type { InputAcceptance, RunHandle } from "../executors/types.js";
import { awaitTurnInput, lastWordOnInput, logTurnInputAcceptance, settleLateTurnInput } from "../turn-input-acceptance.js";

export interface TurnLaunch {
  /** 拿去问的是闸口上收下的哪一句（pending-note.ts）。没送到时记在那一行上，重送凭它换掉那一行。 */
  noteId?: string;
  /** 抛错 = 这一轮不起。 */
  asking?: () => Promise<void>;
  hold?: () => Promise<string | null>;
  /** 抛错 = 这一轮按失败收，进程一并收掉；收没收下照样问清楚。 */
  begun?: () => Promise<void>;
  /** 只在确认收下时调，至多一次。收下了就是定论：本地记录没写成由它自己补（heard-lines.ts），不许抛出来让这一轮算失败。 */
  delivered: () => Promise<void>;
  /** 只在**确证没收下**时调，至多一次；可能迟到，那一轮早就结束了。两个都没调过 = 说不上来，跟没收下是两回事。 */
  refused: () => Promise<void>;
}

/** 一轮失败、人的那句话没确认收下：写进那一轮的提示里，刷新后也看得见它没丢、接下来会怎样。 */
export const undeliveredNote = (word: Exclude<InputAcceptance, "accepted">): string => word === "refused"
  ? "讨论者没有收到你刚才说的那句话。它还留着，会自动再送；也可以现在就重试。"
  : "说不清讨论者收没收到你刚才说的那句话，没有自动再问一遍。它还留着：重试，或者再说一句，都会一起送过去。";

/**
 * 有界地等这一轮的回执，按三档分别交给 `delivered` / `refused`；说不上来的两个都不调，迟到的结论到了再补。
 * 等在消费输出之前：人的那句话要排在这一轮发言的开始行前面。交回来的是「最后再问一次是哪一档」，给那一轮失败收尾时用。
 */
export async function confirmDelivery(
  taskId: string, handle: Pick<RunHandle, "inputAccepted">, launch: Pick<TurnLaunch, "delivered" | "refused">,
): Promise<() => Promise<InputAcceptance>> {
  let word: InputAcceptance = "unknown";
  const settle = async (acceptance: InputAcceptance) => {
    if (word !== "unknown" || acceptance === "unknown") return;
    word = acceptance;
    await (acceptance === "accepted" ? launch.delivered() : launch.refused());
  };
  const acceptance = await awaitTurnInput(handle);
  logTurnInputAcceptance(acceptance, `讨论 ${taskId}`);
  await settle(acceptance);
  if (acceptance === "unknown") settleLateTurnInput(handle, `讨论 ${taskId}`, settle);
  return async () => {
    await settle(await lastWordOnInput(handle.inputAccepted, word));
    return word;
  };
}
