// Bot 对话的回合（docs/bots.md §1、§2）。对话就是一条任务（bot/store.ts），这里管它跟普通任务回合不一样的三处：
//
//  ① **每一轮都是续聊**：对话一直停在 done，不管这一轮是用户说话、系统唤醒还是哨兵叫醒，都按续聊结算 ——
//     回合结束回到 done，不需要 complete_task，没交卷也不会被判失败（follow-up-held.ts `turnFollowUpFrom`）。
//  ② **上下文由 Navi 管**：不发「你被叫来协作这个任务」和完成协议。新起的上下文（头一轮、换了执行器、压缩 / 清空 /
//     瘦身之后重建、旧会话接不上、切回的执行器缺了另一位期间的对话）带全四层：人设 → 记忆 → 压缩摘要 → 最近原话
//     （bot/context-view.ts）；续上的会话里这些本来就有，只在人设或记忆变了时补一份新版。起跑前的补压缩、补对话进度、
//     瘦身判断在 bot/context-turn.ts。
//  ③ **只读沙箱**：只能写家目录、只能读看得见的项目（范围 bot/confine.ts，落地 executors/write-confine.ts）。只有 claude / codex / agy 接好了，别的执行器直接拒跑，
//     不能因为用户在对话里 @ 了别的智能体就绕开只读。
//  ④ **@ 不换 Bot 自己**：用户这句话里 @ 的执行器是给这句话引出的任务的（docs/bots.md §2），Bot 照旧用自己的执行器回答。
//     起跑前从这一轮的参数里摘出来（`splitBotMention`），按这一句的方向身份记下（bot/turn-target.ts），派活时凭身份取（bot/dispatch.ts）。
import type { AgentType } from "@navi/shared";
import type { DispatchRunTarget } from "@navi/shared/dispatch-target";
import type { WriteConfinement } from "../executors/write-confine.js";
import type { ContinueTaskOptions } from "../task-continue-options.js";
import { botAgentRefusal, botById, botOfTask, type BotRow } from "./registry.js";
import { dropBotInputTarget, noteBotInputTarget } from "./turn-target.js";
import { botConfinement, relocatedLines, unreadableLines } from "./confine.js";
import { memoryText } from "./memory-prompt.js";
import { markSeen } from "./memory-store.js";
import { readConversation } from "./context-record.js";
import { botStanding, conversationLayers, standingRefresh } from "./context-view.js";
import { botAttachments } from "./files.js";
import { afterCut, claimTurnSeq, latestCut, missesConversation, recordSeed, seedOf, standingHash } from "./context-store.js";

export interface BotTurnFrame {
  bot: BotRow;
  confine: WriteConfinement;
  /** ①② 常驻层：新上下文时整份；续上的会话里只在变了时给新版，没变是空串。这一轮有读不到的、要换个写法读的，接在后面说。 */
  brief: string;
  /** ③④ 压缩摘要 + 最近原话：只有新上下文才有。 */
  history: string;
  /** 每轮消息尾部那一句，替换普通任务的完成协议提醒。 */
  completion: string;
  /**
   * 这一轮的输入确认送达之后调：记下这条会话行的 CLI 上下文里现在是哪一版设定、对话交到了哪。记的是拼这份输入时
   * 定下的事实，回执迟到也不会把之后别人说的话算进去（bot/context-store.ts `recordSeed`）。
   */
  accepted: (sessionId: string) => Promise<void>;
}

/** 这条任务是 Bot 的对话就给那个 Bot；不是返回 null。只查不抛：续聊身份要在任何可能抛错的解析之前落库。 */
export async function botConversation(taskId: string): Promise<BotRow | null> {
  return botOfTask(taskId);
}

/**
 * Bot 的对话上：把 @ 的执行器从这一轮的参数里摘出来，Bot 用自己的执行器跑。不是 Bot 的对话原样返回。
 * 系统代写的回合（任务回报、定时）没有「这句话」，派活交给谁回到默认，所以 mention 是 null。
 * `note`：这一句的方向身份定下来、送出去之前调，按它记下派活交给谁（不是 Bot 的对话什么都不做）。
 */
export async function splitBotMention(taskId: string, opts: ContinueTaskOptions): Promise<{
  opts: ContinueTaskOptions; mention: DispatchRunTarget | null; note: (directionToken: string) => Promise<void>;
}> {
  const bot = await botOfTask(taskId);
  if (!bot) return { opts, mention: null, note: async () => {} };
  const { agent, executorId, model, reasoningEffort, ...rest } = opts;
  const mention = agent && !opts.byBackend
    ? { agentType: agent, executorId: executorId ?? null, model: model ?? null, reasoningEffort: reasoningEffort ?? null }
    : null;
  return { opts: rest, mention, note: (directionToken) => noteBotInputTarget(bot, directionToken, mention) };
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
 * 这一轮的框架。`fresh` = 这一轮没有续上旧的 CLI 会话；`sessionId` = 这一轮落在哪一条会话行（续的那条，或新开的那条）；
 * `turnToken` = 这一轮的回合凭证：记下这一轮的 Bot 知道的是哪一版记忆（memory-store.ts `markSeen`）—— 新起的上下文
 * 整本带着；续上的会话里要么补了新版、要么指纹没变（它手里那份跟现在一字不差），两种都是现在这一版。
 * `attachments` = 用户这一句带的附件：连同以前发过的，这一轮都读得到（bot/files.ts）。
 * `visible` = 送进来的回报按哪份可见项目展开的（读范围用同一份，见 ContinueTaskOptions.botVisible）。
 * `prepare` = 这一轮的执行器给读写范围补上它自己要的那几处（AgentExecutor.prepareConfine）。
 * 拼的同时给这条会话行分配回合序号（bot/context-store.ts `claimTurnSeq`），所以只能在回合锁里、真要起跑时调。
 * 执行器不能当 Bot（botAgentRefusal）直接抛（按起跑失败收口）。
 */
export async function botTurnFrame(bot: BotRow, agent: AgentType, turn: { fresh: boolean; sessionId: string; turnToken: string; visible?: ReadonlySet<string>; attachments?: readonly string[]; prepare?: (confine: WriteConfinement) => Promise<WriteConfinement> }): Promise<BotTurnFrame> {
  const refusal = botAgentRefusal(agent);
  if (refusal) throw new Error(refusal);
  const current = (await botById(bot.id)) ?? bot;
  const memory = await memoryText(current.id);
  await markSeen(current.id, turn.turnToken, memory.revision);
  const seq = await claimTurnSeq(current.id, turn.sessionId);
  const entries = await readConversation(current.taskId);
  const files = await botAttachments(current, entries, turn.attachments);
  const scope = await botConfinement(current, turn.visible, files);
  const confine = await turn.prepare?.(scope) ?? scope;
  const standing = botStanding(current, memory.text, confine.codex?.home);
  const hash = standingHash(standing);
  const base = { bot: current, confine, completion: BOT_TURN_NOTE };
  const notes = shutNote(confine) + relocatedNote(relocatedLines(confine, agent));
  if (turn.fresh) {
    const cut = await latestCut(current.id);
    return {
      ...base, brief: standing + notes, history: conversationLayers(cut, afterCut(entries, cut)),
      // 记录里的话整份交过去了：进度就是这一轮自己。
      accepted: (sessionId) => recordSeed(current.id, sessionId, { hash, covered: seq, seq }, true),
    };
  }
  // 续上的会话：缺的对话由起跑前那一道改成重建（bot/context-turn.ts），这里只补设定。进度只在它本来就不缺的时候
  // 往前挪 —— 缺着的（起跑前那一道没拦下来）原样留着，不因为又收下了一份不带那段对话的输入就被当成补上了。
  const seed = await seedOf(turn.sessionId);
  const prior = seed?.coveredSeq ?? 0;
  const covered = await missesConversation(current, turn.sessionId, prior) ? prior : seq;
  return {
    ...base, brief: (seed?.standingHash === hash ? "" : standingRefresh(standing)) + notes, history: "",
    accepted: (sessionId) => recordSeed(current.id, sessionId, { hash, covered, seq }, false),
  };
}

/** 看得见却读不到的地方：不说的话，它会把「被拒了」当成没有权限，或者编一个内容出来。 */
function shutNote(confine: WriteConfinement): string {
  const shut = [...confine.disk?.shut ?? [], ...confine.codex?.skipped ?? []];
  if (!shut.length) return "";
  return `\n\n【这一轮读不到的地方】\n${unreadableLines(shut)}\n用户问到它们时照实说读不到和原因，不要猜里面的内容。\n\n`;
}

const relocatedNote = (lines: string) => lines
  && `\n\n【登记的是软链接的项目】\n${lines}\n在命令里读它们要写箭头后面的真实位置，写前面那个会被拒。\n\n`;

const BOT_TURN_NOTE = "\n\n(Navi:这是你和用户的对话,不是一条任务。回答完直接结束本轮,不需要调用 complete_task。)";
