// Bot 的哨兵：命令由 Navi 起，不在执行器的沙箱里，所以给它套上跟 Bot 回合同一份范围的系统沙箱（executors/command-confine.ts）
// —— 只读得到看得见的项目和用户发给它的附件、最多写得了家目录、不通网络。套不上的机器上照旧不许起。
//
// 范围在起的那一刻定下，盯多久就用多久（最长一小时），跟回合「规则起跑时定下、整轮不变」同一条口径：收回项目之后，
// 在盯的这一个照旧盯完，要立刻停由用户点停。
//
// 醒来那一头不用另写：Bot 的对话停在 done 是「这句答完了」，哨兵结果照样叫得醒它（shared `monitorBlockedReason`）。
import type { WriteConfinement } from "../executors/write-confine.js";
import { commandSandboxAsks, commandSandboxAvailable, commandSandboxProblem } from "../executors/command-confine.js";
import { windowsUnreadable } from "../executors/command-confine-win-policy.js";
import { botConfinement, unreadableLines } from "./confine.js";
import { readConversation } from "./context-record.js";
import { botAttachments } from "./files.js";
import type { BotRow } from "./registry.js";

export const botMonitorUnavailable = () => "这台机器上 Bot 不能挂哨兵：哨兵的命令由 Navi 代跑，得先能把它关进跟 Bot 一样的只读沙箱。"
  + commandSandboxProblem()
  + "要跑的命令在自己这一轮里跑完，或者派一条任务。";

/** 挂上之后告诉 Bot 怎么收这一轮：工具说明里那句「用 pause_task 收尾」是说给普通任务的。 */
export const BOT_MONITOR_NOTE = "这是你和用户的对话：挂好就照常把话说完、直接结束这一轮，不用 pause_task。有结果 Navi 会在这条对话里叫醒你。";

/** 这一个哨兵读不到的项目也在挂的时候说：不说的话，它会一直等一份根本读不到的日志。 */
export function botMonitorNote(confine: WriteConfinement): string {
  const shut = windowsUnreadable(confine);
  return shut.length ? `${BOT_MONITOR_NOTE}\n这个哨兵读不到下面这些项目，要盯的在里面就停掉它，照实告诉用户原因：\n${unreadableLines(shut)}\n` : BOT_MONITOR_NOTE;
}

/** `cwd` = 命令要在哪儿跑：Bot 指的可能是个连不上的目录，跟范围一起先问好。 */
export async function botMonitorConfinement(bot: BotRow, cwd?: string | null): Promise<WriteConfinement | null> {
  if (!commandSandboxAvailable()) return null;
  return botConfinement(bot, undefined, await botAttachments(bot, await readConversation(bot.taskId)), [...commandSandboxAsks(), ...cwd ? [cwd] : []]);
}
