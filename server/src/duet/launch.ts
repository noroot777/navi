// 一轮发言怎么起跑，拿着人说的那句话去问时怎么送到。
//
// 送没送到只看回执（三档见 turn-input-acceptance.ts，待发送消息同一份）：`run()` 返回只证明进程在，codex 的输入是之后才走
// 协议送出去的，可能被明确拒收，也可能说不上来。人说的那句话只有确认收下了才算谈过。
//
// 明确拒收的接着送，而且**就在这一轮里送**：任务一直是「在跑」，回合锁一直占着，停止、分组暂停、归档、验收都照常对着一场
// 在跑的讨论起作用，隔一会儿再试的那段空当里也一样（waitToResend）。这一轮收了就不再有谁会把它叫起来 —— 放到这一轮之外
// 去重送的话，一场已经停下的讨论随时会自己动，上面每一样都得再为它立一道边界。说不上来的不重送：再问就可能是第二遍。
import type { StopSettle } from "../runs.js";
import { CanceledRun, discardStartingRun, isCanceling, markStopped, takeStartFreeze, trackRun } from "../runs.js";
import type { InputAcceptance, RunHandle } from "../executors/types.js";
import { isExecutionNotice } from "../session-notice.js";
import { awaitTurnInput, lastWordOnInput, logTurnInputAcceptance, settleLateTurnInput } from "../turn-input-acceptance.js";

export interface TurnLaunch {
  /** 马上要拿那句话去问了：先留个记号，进程死在回执落下之前时，重启后认得出「说不清问没问到」。抛错 = 不起。 */
  asking?: () => Promise<void>;
  /** 起跑前最后一次按持久事实问「还准不准起」（没人点、系统自己起的才带）；非 null = 不起，这一场照它落位。 */
  hold?: () => Promise<StopSettle | null>;
  /** CLI 起来了。抛错 = 这一轮按失败收，进程一并收掉；收没收下照样问清楚。 */
  begun?: () => Promise<void>;
  /** 这一轮带着人说的话才有。只在确认收下时调，至多一次，可能迟到。收下了就是定论：本地记录没写成由它自己补（heard-lines.ts），不许抛出来让这一轮算失败。 */
  delivered?: () => Promise<void>;
  /** 这一次确证没问到：没起来、起跑前被停下，或者明确拒收。`asking` 留的记号退回去。 */
  unasked?: () => Promise<void>;
}

// 越隔越久，合起来大约半小时；到头了这一轮按失败收，留给用户。
const RESEND_MS = [200, 1_000, 3_000, 10_000, 30_000, 60_000, 120_000, 300_000, 600_000, 600_000];

/** 一轮失败、人的那句话没确认收下：写进那一轮的提示里，刷新后也看得见它没丢、接下来怎么办。 */
export const undeliveredNote = (word: Exclude<InputAcceptance, "accepted">): string => word === "refused"
  ? "讨论者没有收到你刚才说的那句话，不会再自动送。它还留着：重试，或者再说一句，都会一起送过去。"
  : "说不清讨论者收没收到你刚才说的那句话，没有自动再问一遍。它还留着：重试，或者再说一句，都会一起送过去。";

export const resendingNote = (waitMs: number, why: string): string =>
  `讨论者没有收到你刚才说的那句话${why ? `（${why}）` : ""}，${waitMs < 1_000 ? "马上" : waitMs < 60_000 ? `${waitMs / 1_000} 秒后` : `${waitMs / 60_000} 分钟后`}再送。不想等就点停止，它会留着。`;

/**
 * 这一场此刻被停了没有：停了就抛，收场照停的那一下落位（run-state.ts failDuet）。**同步**：CLI 起跑、开门、收口这几步都不能在
 * 问完之后再隔一个 await，那期间按下的停就漏过去了。`held` = 刚查回来的持久事实（没人点的起跑才查）。
 * 停在两轮之间没有进程可杀，留下的只有起跑撤回标记；转成停止标记再抛，并行的另一位也认得到，撤回的是这一场。
 */
export function refuseIfStopped(taskId: string, held: StopSettle | null = null): void {
  const freeze = takeStartFreeze(taskId) ?? held;
  if (freeze) markStopped(taskId, freeze);
  if (isCanceling(taskId)) throw new CanceledRun();
}

/**
 * 讨论的每一次发言都从这里起跑，停没停在这里定论（同单飞那条路，turn-freeze.ts）：先取持久事实（最后一个 await），再同步判。
 * `start` 里不能有 await：停止请求落进那个窗口就既杀不到也拦不住。
 *
 * `waiting` = 明确没收下、`waitMs` 之后再送，在开始等之前调，`why` 是执行器说的原因。返回的 `lastWord` 是「最后再问一次收没收下」，给这一轮失败收尾时用；
 * 不带话的发言没有。
 */
export async function launchTurn(
  taskId: string, launch: TurnLaunch | undefined, waiting: (waitMs: number, why: string) => void, start: () => RunHandle,
): Promise<{ handle: RunHandle; lastWord?: () => Promise<InputAcceptance> }> {
  for (let tries = 0; ; tries++) {
    await launch?.asking?.();
    let handle: RunHandle;
    try {
      const held = await launch?.hold?.() ?? null;
      refuseIfStopped(taskId, held);
      handle = start();
    } catch (error) {
      await launch?.unasked?.();
      throw error;
    }
    trackRun(taskId, handle);
    if (!launch) return { handle };
    const { delivered } = launch;
    try {
      try {
        await launch.begun?.();
      } catch (error) {
        // 输入可能已经交出去了：先收掉进程（没落定的回执跟着落定），再按回执记下讨论者收没收到，不当成没问过。
        try { handle.kill(); } catch { /* 已经退了 */ }
        if (delivered) await confirmDelivery(taskId, handle, delivered);
        throw error;
      }
      if (!delivered) return { handle };
      const lastWord = await confirmDelivery(taskId, handle, delivered);
      const waitMs = RESEND_MS[tries];
      if (lastWord.soFar() !== "refused" || waitMs === undefined || isCanceling(taskId)) return { handle, lastWord: lastWord.ask };
      const why = await refusalReason(handle);
      discardStartingRun(taskId, handle);
      await launch.unasked?.();
      waiting(waitMs, why);
      await waitToResend(taskId, waitMs);
    } catch (error) {
      discardStartingRun(taskId, handle);
      throw error;
    }
  }
}

/** 被拒收的那一次，执行器自己说的原因：登录失效、配置不对这类要人去修的，等着再送的时候就得看得见。有界地等，没说就是空的。 */
async function refusalReason(handle: RunHandle): Promise<string> {
  const said: string[] = [];
  const read = (async () => {
    for await (const event of handle.events) if (event.kind === "error" && !isExecutionNotice(event)) said.push(event.message.trim());
  })().catch(() => { /* 说到哪算哪 */ });
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([read, new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_000); })]);
  clearTimeout(timer);
  return said.filter(Boolean).join("；");
}

/** 等到再送的点。这当中没有进程可杀，停止、暂停留下的是撤回标记：一直看着它，不等到点才认。 */
async function waitToResend(taskId: string, waitMs: number): Promise<void> {
  for (const until = Date.now() + waitMs; ;) {
    refuseIfStopped(taskId);
    const left = until - Date.now();
    if (left <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, Math.min(left, 100)));
  }
}

/** 有界地等这一轮的回执。收下了（迟到的也算）就调 `delivered`。等在消费输出之前：人的那句话要排在这一轮发言的开始行前面。 */
async function confirmDelivery(
  taskId: string, handle: Pick<RunHandle, "inputAccepted">, delivered: () => Promise<void>,
): Promise<{ soFar: () => InputAcceptance; ask: () => Promise<InputAcceptance> }> {
  let word: InputAcceptance = "unknown";
  const settle = async (acceptance: InputAcceptance) => {
    if (word !== "unknown" || acceptance === "unknown") return;
    word = acceptance;
    if (word === "accepted") await delivered();
  };
  const acceptance = await awaitTurnInput(handle);
  logTurnInputAcceptance(acceptance, `讨论 ${taskId}`);
  await settle(acceptance);
  if (acceptance === "unknown") settleLateTurnInput(handle, `讨论 ${taskId}`, settle);
  return {
    soFar: () => word,
    ask: async () => {
      await settle(await lastWordOnInput(handle.inputAccepted, word));
      return word;
    },
  };
}
