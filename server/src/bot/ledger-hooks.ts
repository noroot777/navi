// 账本里那几笔不在 bot/ 里发生的事，挂在事件发生处的一行调用（bot/ledger.ts 文件头的位置表）。
import { botOfTaskNow } from "./registry.js";
import { noteBotLedger } from "./ledger.js";

/** 定时消息真送进了 Bot 的对话（pending-dispatch.ts，回合收下那一刻）。 */
export function noteBotScheduleRuns(messages: { taskId: string; mode: string; text: string }[]): void {
  for (const message of messages) {
    if (message.mode !== "timed") continue;
    const bot = botOfTaskNow(message.taskId);
    if (bot) noteBotLedger({ botId: bot.id, kind: "schedule_ran", summary: `定时：${message.text}` });
  }
}
