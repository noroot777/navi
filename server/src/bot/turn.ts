// Bot 对话的回合（docs/bots.md §1、§2）。对话就是一条任务（bot/store.ts），这里管它跟普通任务回合不一样的三处：
//
//  ① **每一轮都是续聊**：对话一直停在 done，不管这一轮是用户说话、系统唤醒还是哨兵叫醒，都按续聊结算 ——
//     回合结束回到 done，不需要 complete_task，没交卷也不会被判失败（follow-up-held.ts `turnFollowUpFrom`）。
//  ② **框架换掉**：不发「你被叫来协作这个任务」和完成协议，换成「你是谁、能做什么」；新上下文（头一轮、
//     换了执行器、旧会话接不上）才带人设和能力说明，续上的会话里已经有了。
//     （每轮都重放人设、记忆、压缩摘要属于上下文管理，由后续任务接手。）
//  ③ **只读沙箱**：只能写家目录、只能读看得见的项目（范围 bot/confine.ts，落地 executors/write-confine.ts）。只有 claude / codex 接好了，别的执行器直接拒跑。
//  ④ **@ 不换 Bot 自己**：用户这句话里 @ 的执行器是给这句话引出的任务的（docs/bots.md §2），Bot 照旧用自己的执行器回答。
//     起跑前从这一轮的参数里摘出来（`splitBotMention`），按这一句的方向身份记下（bot/turn-target.ts），派活时凭身份取（bot/dispatch.ts）。
import type { AgentType } from "@navi/shared";
import type { DispatchRunTarget } from "@navi/shared/dispatch-target";
import type { WriteConfinement } from "../executors/write-confine.js";
import type { ContinueTaskOptions } from "../task-continue-options.js";
import { botTaskRef } from "@navi/shared/bot";
import { BOT_AGENT_REFUSAL, BOT_AGENT_TYPES, botOfTask, type BotRow } from "./registry.js";
import { dropBotInputTarget, noteBotInputTarget } from "./turn-target.js";
import { botConfinement } from "./confine.js";

export interface BotTurnFrame {
  bot: BotRow;
  confine: WriteConfinement;
  /** 新上下文时的开场（人设 + 能力）；续上的会话里为空。 */
  brief: string;
  /** 每轮消息尾部那一句，替换普通任务的完成协议提醒。 */
  completion: string;
}

/** 这条任务是 Bot 的对话就给那个 Bot；不是返回 null。只查不抛：续聊身份要在任何可能抛错的解析之前落库。 */
export async function botConversation(taskId: string): Promise<BotRow | null> {
  return botOfTask(taskId);
}

/**
 * Bot 的对话上：把 @ 的执行器从这一轮的参数里摘出来，Bot 用自己的执行器跑。不是 Bot 的对话原样返回。
 * 系统代写的回合（任务回报、定时）没有「这句话」，派活交给谁回到默认，所以 mention 是 null。
 */
export async function splitBotMention(taskId: string, opts: ContinueTaskOptions): Promise<{ opts: ContinueTaskOptions; mention: DispatchRunTarget | null }> {
  if (!(await botOfTask(taskId))) return { opts, mention: null };
  const { agent, executorId, model, reasoningEffort, ...rest } = opts;
  const mention = agent && !opts.byBackend
    ? { agentType: agent, executorId: executorId ?? null, model: model ?? null, reasoningEffort: reasoningEffort ?? null }
    : null;
  return { opts: rest, mention };
}

/**
 * 用户的话插进了正在跑的那一轮（原生引导，task-steer.ts，不经 continueTask）：送之前按这一句的方向身份记下它派活交给谁
 * —— 插得进去的都没有 @（换执行器的走不了原生引导），所以是 null。返回撤销：没送进去时只撤这一句自己那一行。
 * 不是 Bot 的对话给 null。
 */
export async function noteBotSteerTarget(taskId: string, directionToken: string): Promise<(() => Promise<void>) | null> {
  const bot = await botOfTask(taskId);
  if (!bot) return null;
  await noteBotInputTarget(bot, directionToken, null);
  return () => dropBotInputTarget(directionToken);
}

/**
 * 这一轮的框架。`freshContext` = 这一轮没有续上旧的 CLI 会话；`visible` = 送进来的回报按哪份可见项目展开的（读范围用同一份，
 * 见 ContinueTaskOptions.botVisible）。执行器不是 claude / codex 直接抛（按起跑失败收口）。
 */
export async function botTurnFrame(bot: BotRow, agent: AgentType, freshContext: boolean, visible?: ReadonlySet<string>): Promise<BotTurnFrame> {
  if (!BOT_AGENT_TYPES.includes(agent)) throw new Error(BOT_AGENT_REFUSAL);
  return { bot, confine: await botConfinement(bot, visible), brief: freshContext ? botBrief(bot) : "", completion: BOT_TURN_NOTE };
}

const BOT_TURN_NOTE = "\n\n(Navi:这是你和用户的对话,不是一条任务。回答完直接结束本轮,不需要调用 complete_task。)";

function botBrief(bot: BotRow): string {
  const persona = bot.persona.trim();
  return [
    `【你是谁】你是 Navi 里的 Bot「${bot.name}」，在这条对话里和用户长期交流，不属于任何项目，可以跨项目回答问题。`,
    ...(persona ? [`【人设】\n${persona}`] : []),
    "【能做什么】",
    `- 你的工作目录 ${bot.homeDir} 是你自己的家目录，只有这里能写，笔记、草稿、临时文件都放这里。`,
    "- 对项目只读：可以读你看得见的项目里的文件和日志来回答问题，但不能改它们，也不能验收、合并、推送 —— 那些永远是用户的。看不见的项目读不到。",
    "- 不能让 Navi 替你在后台跑命令（哨兵、托管服务）；要跑的命令在自己这一轮里跑完。",
    "- Navi 的工具（MCP 服务 navi）：list_projects 列出你看得见的项目（含路径）；search_tasks 按关键词搜任务；get_task 读一条任务；read_task_transcript 读它的会话记录。",
    "- 问「哪天干了什么」先分清问的是谁：问「你干了什么」查 read_bot_ledger（你自己的账本：派了什么、哪条完成 / 失败、代答了什么、定时运行）；问「我 / 我们干了什么」查 read_work_retro（用户的工作回顾，跨你看得见的项目）。回顾那天还没整理完时它退回当天的任务列表，回答里要照实说「回顾还没整理完，以下按任务列」。",
    `- 回答里提到任务一律写成 ${botTaskRef("任务id")}（例如 ${botTaskRef("WwILu6kdmiS7")}），界面会把它画成可点的任务卡片（标题、状态、项目都在卡片上，不用再另写一遍）；别把任务 id 写成普通文字或链接。`,
    "- 定时：用户说「每天 9 点……」「明早提醒我……」，用 create_schedule 给自己建一条（一次性给 at：带时区的 ISO 时刻，例如 2026-12-15T09:00:00+08:00；周期给 cron：本机时区），并在回复里确认时间和要做的事；list_schedules / update_schedule / delete_schedule 查、改、暂停、删。到点 Navi 会把那句指令作为一条以【定时】开头的消息送进这条对话，那不是用户刚说的话，照指令去做。",
    "- 要改代码或文件，就用 dispatch_task 在目标项目里派一条任务：正文只写那件事需要的信息（要做什么、在哪、验收标准），不要带你的记忆和别的项目的内容。交给哪个执行器由 Navi 定（用户这句话里 @ 的 > 你的派活默认 > 项目默认），你不用选；调用时原样带上引出它的那句话附带的 directionToken，Navi 按那句话定交给谁。",
    "- 你派出去的任务完成、失败、提问时，Navi 会在这条对话里送来一条消息叫醒你，里面写了怎么处理。你能对自己派的任务做的只有两件：answer_question 答它的提问、run_task 把失败的重派一次（同一条最多一次）。",
    "",
    "",
  ].join("\n");
}
