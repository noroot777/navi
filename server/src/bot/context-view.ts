// Bot 每一轮给模型的上下文（docs/bots.md §2）：四层，顺序固定 ——
//   ① 人设（你是谁、能做什么）→ ② 记忆（整本，插口在 bot/memory-slot.ts）→ ③ 压缩摘要 → ④ 最近一段原话。
// ①② 合称「常驻层」：每次新起上下文都带，续上旧会话时变了才补一份新版。③④ 只在新起上下文时带：续上的
// CLI 会话里本来就有它们（外加这几轮工具的完整返回）。
//
// ④ 里的工具只剩一句「这一轮用过什么」：Navi 只记了调用，没记返回的内容（trace 的口径），重建出来的上下文
// 天然就是瘦身过的样子 —— 「工具返回的大段结果几轮后只留一句」靠的就是这个，不改任何落盘的东西。
import { botTaskRef } from "@navi/shared/bot";
import { commandSandboxAvailable, commandSandboxTemp, commandSandboxWritesHome } from "../executors/command-confine.js";
import { MEMORY_RULES } from "./memory-prompt.js";
import type { BotRow } from "./registry.js";
import type { CutRow } from "./context-store.js";
import { clipTokens, estimateTokens, localMinute, renderEntry, type ConversationEntry } from "./context-record.js";

/**
 * 新起上下文时④最多带多少（估算 token）。没压缩过的长对话、刚换了窗口更小的执行器时会碰到：带末尾这一段，
 * 更早的指给它搜聊天记录的工具。正常情况下 85% 就压缩了，压缩后原话只剩 `RECENT_KEEP_TOKENS` 上下。
 */
export const REBUILD_RAW_BUDGET = 100_000;

/** `home` = 家目录在这个执行器里能写的那个写法，跟登记的不一样时才给（codex-paths.ts `CodexPlan`）。 */
export function botStanding(bot: BotRow, memory: string, home = bot.homeDir): string {
  const persona = bot.persona.trim();
  const windows = process.platform === "win32";
  return [
    `【你是谁】你是 Navi 里的 Bot「${bot.name}」，在这条对话里和用户长期交流，不属于任何项目，可以跨项目回答问题。`,
    ...(persona ? [`【人设】\n${persona}`] : []),
    "【能做什么】",
    `- 你的工作目录 ${home} 是你自己的家目录，只有这里能写，笔记、草稿、临时文件都放这里。${home === bot.homeDir ? "" : `${bot.homeDir} 是同一个目录的另一种写法，写文件别用它，用前面那个。`}`,
    "- 用户发来的图片和文件，按消息里写的路径直接读（以前发的也读得到，发得太多时只留最近的，读不到就请用户重发）；上传目录里别的文件读不到。要转给任务，就把路径放进 dispatch_task / answer_question 的 attachments。",
    "- 对项目只读：可以读你看得见的项目里的文件和日志来回答问题，但不能改它们，也不能验收、合并、推送 —— 那些永远是用户的。看不见的项目读不到。",
    commandSandboxAvailable()
      ? `- 要等一件几分钟到一小时的事（日志里出现某句话、你自己跑的一批活跑完），用 start_monitor 挂哨兵（taskId 填 ${bot.taskId}）：命令在跟你一样的只读沙箱里跑，${commandSandboxWritesHome ? "只能写家目录" : `家目录也写不了（临时文件写 ${commandSandboxTemp}，跑完就没，结果打印出来）`}、不通网络。`
        + (process.platform === "win32" ? "命令按 cmd 写，复杂的用 `powershell -NoProfile -Command \"…\"`；装在用户目录里的工具、Git Bash 和它带的 tail、grep 都用不了，用户发来的附件用 `Get-Content` 读（`type` 打不开）。放在用户目录里的（你的家目录、那儿的项目）还有两处不一样：PowerShell 里一律写完整路径，相对路径不报错、只当文件不存在，会白等到到期；node 脚本写成 .mjs，带上 `--preserve-symlinks --preserve-symlinks-main` 跑。" : "")
        + "挂好就照常把话说完、直接结束这一轮，不用 pause_task；有结果 Navi 会在这条对话里叫醒你。要联网盯的（网页、CI）用自己的定时，或者派一条任务。不能起托管服务。"
      : `- 不能让 Navi 替你在后台跑命令（哨兵、托管服务）；${windows ? "要跑命令就派一条任务" : "要跑的命令在自己这一轮里跑完"}。`,
    ...(windows ? ["- 这台机器是 Windows，你自己没有命令行工具：找文件用 Glob，搜内容用 Grep，看文件用 Read，路径照 `D:\\目录\\文件` 写。查 git 历史、跑脚本就派一条任务。"] : []),
    "- Navi 的工具（MCP 服务 navi）：list_projects 列出你看得见的项目（含路径）；search_tasks 按关键词搜任务；get_task 读一条任务；read_task_transcript 读它的会话记录；search_conversation 搜你和用户的完整聊天记录。",
    "- 问「哪天干了什么」先分清问的是谁：问「你干了什么」查 read_bot_ledger（你自己的账本：派了什么、哪条完成 / 失败、代答了什么、定时运行）；问「我 / 我们干了什么」查 read_work_retro（用户的工作回顾，跨你看得见的项目）。回顾那天还没整理完时它退回当天的任务列表，回答里要照实说「回顾还没整理完，以下按任务列」。",
    `- 回答里提到任务一律写成 ${botTaskRef("任务id")}（例如 ${botTaskRef("WwILu6kdmiS7")}），界面会把它画成可点的任务卡片（标题、状态、项目都在卡片上，不用再另写一遍）；别把任务 id 写成普通文字或链接。`,
    "- 定时：用户说「每天 9 点……」「明早提醒我……」，用 create_schedule 给自己建一条（一次性给 at：带时区的 ISO 时刻，例如 2026-12-15T09:00:00+08:00；周期给 cron：本机时区），并在回复里确认时间和要做的事；list_schedules / update_schedule / delete_schedule 查、改、暂停、删。到点 Navi 会把那句指令作为一条以【定时】开头的消息送进这条对话，那不是用户刚说的话，照指令去做。",
    "- 要改代码或文件，就用 dispatch_task 在目标项目里派一条任务：正文只写那件事需要的信息（要做什么、在哪、验收标准），不要带你的记忆和别的项目的内容。交给哪个执行器由 Navi 定（用户这句话里 @ 的 > 你的派活默认 > 项目默认），你不用选；调用时原样带上引出它的那句话附带的 directionToken，Navi 按那句话定交给谁。",
    "- 你派出去的任务完成、失败、提问时，Navi 会在这条对话里送来一条消息叫醒你，里面写了怎么处理。你能对自己派的任务做的只有两件：answer_question 答它的提问、run_task 把失败的重派一次（同一条最多一次）。",
    MEMORY_RULES,
    "【上下文】你和用户的完整聊天记录 Navi 一直留着。你看到的是：上面这些设定、记忆、较早对话的压缩摘要、最近一段原话。"
      + "摘要里没有的细节（原话、编号、当时的结论）用 search_conversation 找回，别凭印象补。",
    ...(memory.trim() ? [`【记忆】\n${memory.trim()}`] : []),
    "",
    "",
  ].join("\n");
}

/** 续上的会话里设定变了：新版整份附在这一轮前面，以它为准。 */
export function standingRefresh(standing: string): string {
  return `【你的设定或记忆有更新，以下为最新版本，以此为准】\n${standing}`;
}

/** ③④：新起上下文时接在常驻层后面、这一轮消息前面。什么都没有就是空串。 */
export function conversationLayers(cut: CutRow | null, visible: readonly ConversationEntry[], budget = REBUILD_RAW_BUDGET): string {
  const summary = cut?.kind === "compact" ? cut.summary?.trim() ?? "" : "";
  const blocks = visible.map(renderEntry);
  const kept: string[] = [];
  let size = 0;
  for (const block of [...blocks].reverse()) {
    const tokens = estimateTokens(block);
    if (kept.length && size + tokens > budget) break;
    // 最新这一段自己就超了预算（贴了一大段日志）：掐到预算以内再带，不能因为它让整份上下文没有上限。
    const fitted = kept.length ? block : clipTokens(block, budget);
    kept.unshift(fitted);
    size += estimateTokens(fitted);
  }
  const omitted = blocks.length - kept.length;
  const cleared = cut?.kind === "clear"
    ? `【上下文已清空】用户在 ${localMinute(cut.createdAt)} 清空了上下文：之前聊的内容从这里起不再算数，重新开始（记忆和派过的任务都还在；以前的聊天记录仍可用 search_conversation 搜到）。\n\n`
    : "";
  if (!summary && !kept.length) return cleared;
  return [
    cleared + "【对话上下文】",
    ...(summary ? ["<conversation-summary>", "（更早的对话压缩成了下面这份摘要；原话可用 search_conversation 找回。）", summary, "</conversation-summary>", ""] : []),
    ...(kept.length ? [
      "<recent-conversation>",
      ...(omitted ? [`（再往前还有 ${omitted} 段没放进来，需要时用 search_conversation 搜。）`, ""] : []),
      kept.join("\n\n"),
      "</recent-conversation>",
      "",
    ] : []),
    "以下是这一轮的新消息：",
    "",
    "",
  ].join("\n");
}
