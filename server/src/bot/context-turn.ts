// Bot 对话的上下文怎么接到回合上（docs/bots.md §2）。三处：
//
//  ① 回合收口之后（事件总线 task.status → 等回合锁放开）：水位到 85% 就自动压缩（bot/context-compact.ts）。占的是
//     同一把回合锁，期间用户的话进待发送托盘，压完自动送出；要是托盘里的话抢先起了下一轮，就由②补。
//  ② 回合起跑前（orchestrator，已占着回合锁，必须排在挑会话之前）：
//     · 补压缩：①没赶上的（服务在那一下之前重启了）在这里补，同一个水位只试一次；
//     · 补对话进度：要续的那条 CLI 会话缺了别的执行器期间说的话（切回用过的执行器），改成重建；
//     · 瘦身：续上的 CLI 会话里，几轮之前工具返回的大段内容还原样躺着（CLI 不让改它的历史）。满足下面三条就让这一轮换
//       一条新 CLI 会话、按 Navi 自己的视图重建 —— 视图里工具只剩一句「用过什么」（bot/context-view.ts），这些
//       大段结果就从模型眼前消失了，落盘的东西一样没动：
//         a. 这条会话种下之后至少跑了 `SLIM_AFTER_TURNS` 轮（刚重建的不折腾）；
//         b. CLI 报的水位比 Navi 视图估出来的多出一大截（`SLIM_MIN_BULK`，或窗口的 15%）—— 多出来的就是工具的往返；
//         c. 缓存已经凉了（上一轮收口过了 `CACHE_TTL_MS`，续上旧会话本来也要整份重读），或者水位已过 60%（再不瘦就要压缩了）。
//       这一条参照 OpenClaw 的 cache-ttl 剪枝：缓存热着的时候重建会白白丢掉缓存，凉了再剪，不额外花钱。
//  ③ 拼这一轮的消息（bot/turn.ts）：新起的上下文带全四层；续上的只在人设 / 记忆变了时补一份新版。
import type { AgentType } from "@navi/shared";
import { contextRatio, effectiveContextWindow } from "@navi/shared/usage";
import { sessionContext } from "../usage.js";
import { bus } from "../bus.js";
import { claimNonTurn, whenTurnIdle } from "../runs.js";
import { isDiagnosticSession } from "../turn-failure.js";
import { botById, botOfTaskNow, type BotRow } from "./registry.js";
import { AUTO_COMPACT_RATIO, BOT_CONTEXT_ROLE, compactBotContext } from "./context-compact.js";
import { botMemoryBlock } from "./memory-slot.js";
import { estimateTokens, readConversation } from "./context-record.js";
import { botStanding, conversationLayers } from "./context-view.js";
import { afterCut, botSessionRows, firstAttempt, latestCut, markRebuild, seedOf, turnsSince } from "./context-store.js";

export const SLIM_AFTER_TURNS = 3;
export const SLIM_MIN_BULK = 20_000;
export const CACHE_TTL_MS = 5 * 60_000;
const SLIM_HOT_RATIO = 0.6;
/** CLI 自己的系统提示和工具说明，估个量（claude、codex 都在一两万 token 上下）。 */
const CLI_OVERHEAD = 15_000;

type SessionRow = Awaited<ReturnType<typeof botSessionRows>>[number];

/** 自动压缩到点了没有：最近收口的那条会话行报的水位过了 85%，而且这个水位是最近一刀之后的。 */
export async function autoCompactDue(bot: BotRow): Promise<{ ratio: number; mark: string } | null> {
  const latest = (await botSessionRows(bot.taskId))
    .filter((row) => !isDiagnosticSession(row) && row.endedAt)
    .sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""))[0];
  // 已经标了重建（刚压过、刚删过消息）：那个水位属于马上就要换掉的 CLI 会话。
  if (!latest || latest.contextRebuildAt) return null;
  const ratio = contextRatio(sessionContext(latest));
  if (ratio === null || ratio < AUTO_COMPACT_RATIO) return null;
  const cut = await latestCut(bot.id);
  if (cut && cut.createdAt >= latest.endedAt!) return null;
  return { ratio, mark: `${latest.id}@${latest.endedAt}` };
}

/** 到点了、占得到锁、这个水位没试过 → 压一次。`lockHeld` = 调用方已经占着（回合起跑前）。 */
async function autoCompact(bot: BotRow, lockHeld: boolean): Promise<void> {
  try {
    // 先判再占：绝大多数回合收口时不到点，不为它占一下锁。
    if (!lockHeld && !(await autoCompactDue(bot))) return;
    const release = lockHeld ? () => {} : claimNonTurn(bot.taskId, BOT_CONTEXT_ROLE);
    // 占不到 = 下一轮已经起来了（托盘里的话先送出去了）：由那一轮起跑前补压。
    if (!release) return;
    try {
      const due = await autoCompactDue(bot);
      if (!due || !firstAttempt(bot.id, due.mark)) return;
      await compactBotContext(bot, { trigger: "auto", ratio: due.ratio }, true);
    } finally {
      release();
    }
  } catch (error) {
    console.error(`[navi] Bot ${bot.id} 自动压缩异常:`, error);
  }
}

let watching = false;
/**
 * 开机调一次：Bot 的回合一收口，等回合锁放开就看要不要压缩（①）。
 *
 * 放锁那一刻排着的交接（续跑、引导）多半要同步占下一轮，这里不跟它们抢：挪到下一拍再判。
 */
export function startBotContextWatch(): void {
  if (watching) return;
  watching = true;
  bus.subscribe((event) => {
    if (event.type !== "task.status" || event.status === "running" || event.status === "queued") return;
    const bot = botOfTaskNow(event.taskId);
    if (bot) whenTurnIdle(event.taskId, () => { setImmediate(() => void autoCompact(bot, false)); });
  });
}

/** ② 回合起跑前（已占回合锁，排在挑会话之前）。`agent` = 这一轮用哪位智能体（决定续哪条会话行）。 */
export async function prepareBotTurn(bot: BotRow, agent: AgentType): Promise<void> {
  // 设置可能刚改过（人设、可见项目）：按库里的最新一份。
  const current = (await botById(bot.id)) ?? bot;
  await autoCompact(current, true);
  const rows = (await botSessionRows(current.taskId)).filter((session) => !isDiagnosticSession(session));
  // 这位智能体名下可能被续上的每一条都过一遍（挑哪一条由 turn-session-pick.ts 定，这里不猜）。
  for (const row of rows.filter((session) => session.agentType === agent && session.role === "single")) {
    if (await behind(row, rows) || await slimDue(current, row)) await markRebuild(row.id);
  }
}

/**
 * 续上这条 CLI 会话会不会缺一段对话：别的会话行（换过执行器）有回合起在它收下的那份输入的对话游标之后。CLI 能续、
 * 设定指纹一样都证明不了它有最新的对话 —— 缺了就重建，用四层上下文把那段交给它（宁可多重建一次，也不让它按
 * 过时的决定回答）。没有种子、游标是空串的老会话行说不清交到了哪，有别人说过话就一律重建。
 */
async function behind(row: SessionRow, rows: readonly SessionRow[]): Promise<boolean> {
  if (!row.cliSessionId || row.contextRebuildAt) return false;
  const others = rows.filter((other) => other.id !== row.id && other.turnStartedAt);
  if (!others.length) return false;
  const covered = (await seedOf(row.id))?.coveredAt ?? "";
  return others.some((other) => other.turnStartedAt! > covered);
}

async function slimDue(bot: BotRow, row: SessionRow): Promise<boolean> {
  if (!row.cliSessionId || row.contextRebuildAt || !row.endedAt) return false;
  const context = sessionContext(row);
  const window = context ? effectiveContextWindow(context) : null;
  if (!context || !window) return false;
  const ratio = context.used / window;
  const cold = Date.now() - Date.parse(row.endedAt) >= CACHE_TTL_MS;
  if (!cold && ratio < SLIM_HOT_RATIO) return false;
  const minBulk = Math.max(SLIM_MIN_BULK, Math.floor(window * 0.15));
  if (context.used < minBulk + CLI_OVERHEAD) return false;
  const seed = await seedOf(row.id);
  if (await turnsSince(row.id, seed?.seededAt ?? row.startedAt) < SLIM_AFTER_TURNS) return false;
  // 先排除便宜的几条，最后才读记录估视图有多大。
  const [entries, cut, memory] = await Promise.all([readConversation(bot.taskId), latestCut(bot.id), botMemoryBlock(bot)]);
  const view = estimateTokens(botStanding(bot, memory) + conversationLayers(cut, afterCut(entries, cut))) + CLI_OVERHEAD;
  return context.used - view >= minBulk;
}
