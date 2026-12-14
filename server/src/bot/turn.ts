// Bot 对话的回合（docs/bots.md §1、§2）。对话就是一条任务（bot/store.ts），这里管它跟普通任务回合不一样的三处：
//
//  ① **每一轮都是续聊**：对话一直停在 done，不管这一轮是用户说话、系统唤醒还是哨兵叫醒，都按续聊结算 ——
//     回合结束回到 done，不需要 complete_task，没交卷也不会被判失败（follow-up-held.ts `turnFollowUpFrom`）。
//  ② **框架换掉**：不发「你被叫来协作这个任务」和完成协议，换成「你是谁、能做什么」；新上下文（头一轮、
//     换了执行器、旧会话接不上）才带人设和能力说明，续上的会话里已经有了。
//     （每轮都重放人设、记忆、压缩摘要属于上下文管理，由后续任务接手。）
//  ③ **只读沙箱**：只能写家目录、只能读看得见的项目（executors/write-confine.ts）。只有 claude / codex 接好了，别的执行器直接拒跑，
//     不能因为用户在对话里 @ 了别的智能体就绕开只读。
import type { AgentType } from "@navi/shared";
import { db } from "../db/index.js";
import { projects } from "../db/schema.js";
import type { WriteConfinement } from "../executors/write-confine.js";
import { resolveNaviDbFile } from "../db/path.js";
import { RUNS_DIR, UPLOADS_DIR } from "../paths.js";
import { BOT_AGENT_REFUSAL, BOT_AGENT_TYPES, botOfTask, type BotRow } from "./registry.js";
import { botVisibleProjectIds } from "./scope.js";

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

/** 这一轮的框架。`freshContext` = 这一轮没有续上旧的 CLI 会话。执行器不是 claude / codex 直接抛（按起跑失败收口）。 */
export async function botTurnFrame(bot: BotRow, agent: AgentType, freshContext: boolean): Promise<BotTurnFrame> {
  if (!BOT_AGENT_TYPES.includes(agent)) throw new Error(BOT_AGENT_REFUSAL);
  return { bot, confine: await botConfinement(bot), brief: freshContext ? botBrief(bot) : "", completion: BOT_TURN_NOTE };
}

/**
 * 只读沙箱：可写根 = 家目录；看得见的项目拒写；看不见的项目、别的 Bot 的家目录，以及 Navi 自己的运行记录、
 * 上传、数据库拒读 —— 后面三样装着所有任务的会话和正文，读得到它们，项目可见性就形同虚设。
 * 可见集跟回合凭证同一份（bot/scope.ts），每一轮起跑现算，撤掉的项目下一轮就读不到了。
 */
export async function botConfinement(bot: BotRow): Promise<WriteConfinement> {
  const [rows, visible] = await Promise.all([
    db.select({ id: projects.id, repoPath: projects.repoPath, botId: projects.botId }).from(projects),
    botVisibleProjectIds(bot),
  ]);
  const others = rows.filter((row) => row.botId && row.botId !== bot.id);
  const ordinary = rows.filter((row) => !row.botId);
  const db_ = resolveNaviDbFile();
  return {
    writeRoot: bot.homeDir,
    protectedPaths: ordinary.filter((row) => visible.has(row.id)).map((row) => row.repoPath),
    hiddenPaths: [
      ...ordinary.filter((row) => !visible.has(row.id)).map((row) => row.repoPath),
      ...others.map((row) => row.repoPath),
      RUNS_DIR, UPLOADS_DIR, db_, `${db_}-wal`, `${db_}-shm`,
    ],
  };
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
    "- 需要改代码或文件时，说清楚该在哪个项目做什么，由用户去派任务。",
    "",
    "",
  ].join("\n");
}
