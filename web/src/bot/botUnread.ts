import type { BotView } from "@navi/shared/bot";
import { coversRead, taskReadRound, type TaskReadEntry, type TaskReads } from "@navi/shared/task-reads";

// Bot 说完一轮、人还没看：窄栏头像上挂一颗点。对话就是一条任务，所以「看没看过」直接记在任务的已读记录里
// （按人存在服务端，lib/taskReadSync.ts），换设备、刷新都还在。
//
// 「说完一轮」= 对话从干活停回来（每一轮都按续聊结算回 done，bot/turn.ts ①），轮次按对话任务的
// updatedAt / endedAt 算，跟任务列表同一个判据（shared/src/task-reads.ts taskReadRound）。还在干活时不算，
// 那时头像上是「在干活」的绿点。

type BotConversation = Pick<BotView, "taskId" | "conversationStatus" | "conversationUpdatedAt" | "conversationEndedAt">;

/** 看了这个 Bot 的对话该记下的那一条；还在干活时没有。 */
export function botReadMark(bot: BotConversation): TaskReadEntry | null {
  const status = bot.conversationStatus;
  if (status !== "done" && status !== "failed" && status !== "canceled") return null;
  return {
    event: `bot:${status}:${bot.conversationUpdatedAt}:${bot.conversationEndedAt ?? ""}`,
    round: taskReadRound({ updatedAt: bot.conversationUpdatedAt, endedAt: bot.conversationEndedAt }),
  };
}

/** 哪几个 Bot 说完了还没被看过。正在看的那个不算（它马上就记成看过）。 */
export function unreadBotIds(bots: (BotConversation & Pick<BotView, "id">)[], reads: TaskReads, viewingBotId: string | null): Set<string> {
  const out = new Set<string>();
  for (const bot of bots) {
    if (bot.id === viewingBotId) continue;
    const mark = botReadMark(bot);
    if (mark && !coversRead(reads[bot.taskId], mark)) out.add(bot.id);
  }
  return out;
}
