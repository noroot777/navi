// 「Bot 说完了」的系统通知（docs/bots.md §7「通知」）：跟任务的系统通知走同一条 SSE 事件 `task.notify`（种类 bot_reply，
// 标题是 Bot 的名字，任务是它的对话），所以开着的网页和桌面端、Hub 推到手机上（hub-local/notices.ts）都是现成的那几条路。
// 弹不弹、写什么在 notify-rules.ts；system-notify.ts 管任务，Bot 的对话不归它（im/attention.ts 整个摘掉了）。
//
// 也靠对账：事件只说「这条对话有动静」，弹什么看回合账（session_turns）上收了口、还没看过的回合。一个回合只判一次，弹不弹
// 都在 bot_reply_notices 里记一行，先记再推 —— 重复的事件、重启、重复对账都不弹第二次。启动几秒后和之后定时各全量对一遍，
// 停机那会儿、事件丢了的补上。
//
//  · 头一回启用：记底（跟任务那边一样，在收拾上一个进程留下的回合之前），已经收口的回合只记账。升级不把以前的回复补弹一遍。
//  · 收口之后等一小会儿（GRACE_MS）再判：正开着这个对话的页面、手机要把「看过了」报上来，那一轮就不弹；正文也在这一会儿里写完。
//  · 看没看过认已读记录（task_reads，跟 Bot 头像上那颗点同一把尺子：记下的轮次不早于这一轮收口的时刻）。
//  · 被停下、被新的话打断的回合不弹：是用户自己打断的。隔了很久才对上的（OLD_MS，多半是关机之前的）也只记账。
//  · 出错只记一句，下一次对账再来；这里什么都不抛给回合结算。
import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { isBookkeepingEvent, naviMcpTool } from "@navi/shared/conversation/executionTrace";
import { splitBotTaskRefs } from "@navi/shared/bot";
import { parseSessionOutput, type ConvSeg } from "@navi/shared/session-output";
import type { ServerEvent } from "@navi/shared";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { botReplyNotices, bots, sessionTurns, taskReads, tasks } from "../db/schema.js";
import { readMeta, writeMeta } from "../im/meta.js";
import { scrubText, scrubTitle } from "../im/scrub.js";
import { parseSessionTrace, sessionTracePath, sessionTranscriptPath } from "../transcript.js";
import { isTurnClaimed } from "../turn-lock.js";
import { now } from "../util.js";
import { readOptional } from "./context-record.js";
import { replyLead, replyRings, type TurnInput } from "./notify-rules.js";
import { botOfTask, botOfTaskNow, type BotRow } from "./registry.js";
import { botWakeKinds } from "./wake.js";

const KIND = "bot_reply";
const BASELINED = "bot-reply-notify-baselined";
const GRACE_MS = 5_000;
/** 回合锁还没放（这一轮还在收尾），隔这么久再看；一直不放也不无限等。 */
const SETTLE_RETRY_MS = 1_000;
const SETTLE_MAX_MS = 60_000;
const OLD_MS = 60 * 60_000;
const SWEEP_MS = 10 * 60_000;

type Notice = Extract<ServerEvent, { type: "task.notify" }>;
type Turn = typeof sessionTurns.$inferSelect;

export class BotReplyNotifier {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private chain: Promise<unknown> = Promise.resolve();
  private ready = false;

  constructor(
    private readonly publish: (notice: Notice) => void = (notice) => bus.publish(notice),
    private readonly graceMs = GRACE_MS,
  ) {}

  /** 头一回启用：已经收口的回合全记成看过，不推。记过就只认一下。 */
  async baseline(): Promise<void> {
    if (this.ready) return;
    if (!(await readMeta(BASELINED))) {
      const ended = await db.select({ id: sessionTurns.id, taskId: sessionTurns.taskId }).from(sessionTurns)
        .innerJoin(bots, eq(bots.taskId, sessionTurns.taskId)).where(isNotNull(sessionTurns.endedAt));
      const at = now();
      for (let i = 0; i < ended.length; i += 200) {
        await db.insert(botReplyNotices).values(ended.slice(i, i + 200).map((turn) => ({ turnId: turn.id, taskId: turn.taskId, at }))).onConflictDoNothing();
      }
      await writeMeta(BASELINED, at);
    }
    this.ready = true;
  }

  /** 这条对话有动静：过一会儿看一眼。bus 订阅里调，不抛。 */
  mark(taskId: string, delay = this.graceMs): void {
    if (this.timers.has(taskId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(taskId);
      void this.reconcile([taskId]).catch((error) => console.error("[navi] Bot 回复通知对账出错:", error));
    }, delay);
    timer.unref?.();
    this.timers.set(taskId, timer);
  }

  async full(): Promise<void> {
    await this.baseline();
    await this.reconcile((await db.select({ taskId: bots.taskId }).from(bots)).map((row) => row.taskId));
  }

  /** 对账排成一条链：同一个回合不会被两次对账同时判。 */
  reconcile(taskIds: string[]): Promise<void> {
    const job = async () => {
      // 没记过底：账上缺的回合分不出是不是以前的，先不说，等全量对账记完底。
      if (!this.ready) return;
      for (const taskId of taskIds) {
        await this.conversation(taskId).catch((error) => console.error(`[navi] Bot 回复通知对账出错 task=${taskId}:`, error));
      }
    };
    const next = this.chain.then(job, job);
    this.chain = next;
    return next;
  }

  private async conversation(taskId: string): Promise<void> {
    const bot = await botOfTask(taskId);
    if (!bot) return;
    const turns = (await db.select({ turn: sessionTurns }).from(sessionTurns)
      .leftJoin(botReplyNotices, eq(botReplyNotices.turnId, sessionTurns.id))
      .where(and(eq(sessionTurns.taskId, taskId), isNotNull(sessionTurns.endedAt), isNull(botReplyNotices.turnId)))
      .orderBy(asc(sessionTurns.endedAt), asc(sessionTurns.id))).map((row) => row.turn);
    for (const turn of turns) {
      const age = Math.abs(Date.now() - Date.parse(turn.endedAt!));
      if (age < this.graceMs) return this.mark(taskId, this.graceMs - age);
      if (age < SETTLE_MAX_MS && await this.settling(turn)) return this.mark(taskId, Math.min(SETTLE_RETRY_MS, this.graceMs));
      const notice = turn.outcome === "stopped" || age > OLD_MS ? null : await noticeOf(bot, turn);
      const fresh = await db.insert(botReplyNotices).values({ turnId: turn.id, taskId, at: now() }).onConflictDoNothing().returning();
      if (notice && fresh.length) this.publish(notice);
    }
  }

  /** 锁还占着，而且占着它的就是这一轮（之后还没有新的回合开过）。 */
  private async settling(turn: Turn): Promise<boolean> {
    if (!isTurnClaimed(turn.taskId)) return false;
    return !(await laterTurn(turn));
  }
}

async function laterTurn(turn: Turn): Promise<boolean> {
  const rows = await db.select({ id: sessionTurns.id, startedAt: sessionTurns.startedAt }).from(sessionTurns).where(eq(sessionTurns.taskId, turn.taskId));
  return rows.some((row) => row.id !== turn.id && row.startedAt > turn.startedAt);
}

/** 主人看过这一轮没有（同 web/src/bot/botUnread.ts）。 */
async function seen(bot: BotRow, turn: Pick<Turn, "endedAt">): Promise<boolean> {
  const read = (await db.select({ round: taskReads.round }).from(taskReads)
    .where(and(eq(taskReads.owner, bot.ownerUserId ?? ""), eq(taskReads.taskId, bot.taskId)))).at(0);
  return !!read && !!turn.endedAt && read.round >= Date.parse(turn.endedAt);
}

async function noticeOf(bot: BotRow, turn: Turn): Promise<Notice | null> {
  const { inputs, said, conclusion, recap } = await readTurn(turn);
  // 提问挂在任务上，不在正文里：只认最后这一轮的，更早的那一问已经答过或者换掉了。
  const question = await laterTurn(turn) ? null
    : (await db.select({ question: tasks.question }).from(tasks).where(eq(tasks.id, turn.taskId))).at(0)?.question ?? null;
  if (!replyRings({ inputs, said, question, recap })) return null;
  const body = question?.trim() ? question : conclusion;
  const mentioned = [...new Set(splitBotTaskRefs(body).flatMap((part) => part.kind === "task" ? [part.taskId] : []))];
  const titles = new Map(mentioned.length
    ? (await db.select({ id: tasks.id, title: tasks.title }).from(tasks).where(inArray(tasks.id, mentioned))).map((row) => [row.id, row.title]) : []);
  // 放在最后看：读正文的那一会儿里也可能看过了。
  if (await seen(bot, turn)) return null;
  return {
    type: "task.notify", taskId: bot.taskId, projectId: bot.projectId, ownerUserId: bot.ownerUserId, kind: KIND,
    key: `${bot.taskId}:${KIND}:${turn.id}`,
    title: scrubTitle(bot.name), subtitle: "",
    body: replyLead(body, (taskId) => titles.get(taskId) ?? null) || scrubText(body, 140),
  };
}

/** 一轮里收下的话、说的话、声没声明只是复述。结论 = 最后一次动手之后说的那段：前面的「我先看看」是过程，不是回复。 */
async function readTurn(turn: Turn): Promise<{ inputs: TurnInput[]; said: string; conclusion: string; recap: boolean }> {
  const [markdown, trace] = await Promise.all([
    readOptional(sessionTranscriptPath(turn.taskId, turn.sessionId)), readOptional(sessionTracePath(turn.taskId, turn.sessionId)),
  ]);
  const segs = parseSessionOutput(markdown, { keepDeleted: true }).filter((seg) => seg.turnStartedAt === turn.startedAt);
  const heard = segs.filter((seg) => seg.kind === "user");
  const inputs = heard.map(inputOf);
  const agent = segs.filter((seg) => seg.kind === "agent");
  const said = agent.map((seg) => seg.text).join("\n\n").trim();
  // 删过话的那一轮只按正文：执行记录里还留着删掉的字。
  const last = agent.some((seg) => seg.deleted) ? null : lastSpeech(trace, turn.startedAt);
  // 正文上没带回合身份的那一轮（transcript-identity.ts：号段接不回来）在这里认不出来：按执行记录里说的话算，别当它没说话。
  return { inputs, said: said || last || "", conclusion: last ?? agent.findLast((seg) => seg.text.trim())?.text ?? "", recap: recapped(trace, turn.startedAt, heard) };
}

/**
 * 声明过只是复述。声明之后才到的那句话，声明的时候它还没看见：那份声明不算。先后看记录号（正文和执行记录共用一个号段），不看
 * 时刻 —— 电脑的时钟会往回跳。缺号的分不出先后，当没声明。
 */
function recapped(trace: string, turnStartedAt: string, heard: ConvSeg[]): boolean {
  const lastHeard = Math.max(...heard.map((seg) => seg.seq ?? Infinity));
  return parseSessionTrace(trace).some(({ event, seq, turnStartedAt: turn }) => turn === turnStartedAt && event.kind === "tool"
    && naviMcpTool(event.name) === "recap_only" && seq !== undefined && seq > lastHeard);
}

function inputOf(seg: Extract<ConvSeg, { kind: "user" }>): TurnInput {
  if (!seg.bySystem) return "user";
  const report = seg.monitorWake || seg.botSchedule ? null : botWakeKinds(seg.text);
  return report ? { report } : "other";
}

function lastSpeech(trace: string, turnStartedAt: string): string | null {
  const runs = [""];
  for (const { event, turnStartedAt: turn } of parseSessionTrace(trace)) {
    if (turn !== turnStartedAt) continue;
    if (event.kind === "text") runs[runs.length - 1] += event.text;
    // 交卷、记一条记忆不算动手：它们多半跟在说完的话后面。
    else if (event.kind === "tool" && naviMcpTool(event.name) !== "remember"
      && !isBookkeepingEvent({ kind: "tool", label: event.name, ...(event.nativeWork ? { nativeWork: event.nativeWork } : {}) })) runs.push("");
  }
  return runs.findLast((run) => run.trim()) ?? null;
}

/** 通知 key 里任务号后面那一段是不是 Bot 的回复。 */
export const isBotReply = (entry: string): boolean => entry.startsWith(`${KIND}:`);

/**
 * 推过的一条此刻还该不该送到手机上：Bot 还在、这一轮还没看过。`entry` 是通知 key 里任务号后面那一段；不是 Bot 回复的给 null，
 * 归 system-notify.ts `noticeStands`。
 */
export async function botReplyStands(taskId: string, entry: string): Promise<boolean | null> {
  if (!isBotReply(entry)) return null;
  const bot = await botOfTask(taskId);
  const turn = (await db.select({ endedAt: sessionTurns.endedAt }).from(sessionTurns)
    .where(and(eq(sessionTurns.id, entry.slice(KIND.length + 1)), eq(sessionTurns.taskId, taskId)))).at(0);
  return !!bot && !!turn && !(await seen(bot, turn));
}

/** 删 Bot 时一起删。 */
export async function deleteBotReplyNotices(taskId: string): Promise<void> {
  await db.delete(botReplyNotices).where(eq(botReplyNotices.taskId, taskId));
}

let shared: BotReplyNotifier | null = null;
let running = false;
const notifier = () => (shared ??= new BotReplyNotifier());

/** 记底（server 启动时，收拾上一个进程留下的回合之前；预览实例不调）。 */
export const baselineBotReplyNotify = (): Promise<void> => notifier().baseline();

/** 起对账（server 启动时，预览实例不起）。头一次全量对账晚几秒，理由同 system-notify.ts。 */
export function startBotReplyNotify(): void {
  if (running) return;
  running = true;
  const current = notifier();
  bus.subscribe((event) => {
    if (event.type === "task.status" && event.status !== "running" && event.status !== "queued" && botOfTaskNow(event.taskId)) current.mark(event.taskId);
  });
  const fullSoon = () => void current.full().catch((error) => console.error("[navi] Bot 回复通知对账出错:", error));
  setTimeout(fullSoon, 5_000).unref?.();
  setInterval(fullSoon, SWEEP_MS).unref?.();
}
