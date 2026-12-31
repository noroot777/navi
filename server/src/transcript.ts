// 会话落盘格式的单点：assistant 正文写 <sessId>.md；结构化事件顺序写
// <sessId>.trace.jsonl，其中相邻 text delta 会先合并成正文片段再落盘。一次性 run
// 与常驻调度台都走这里，因此刷新能把每组 thinking/tool 放回它所启动的正文片段，
// 同时非正文事件绝不会混进 assistant Markdown。
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { AgentType } from "@navi/shared";
import type { RecordIdentity, TextAnchor } from "@navi/shared/session-output";
import { RUNS_DIR, RUNS_FALLBACK_DIR } from "./paths.js";
import { closeProse, sentinelIdentity, traceRecord } from "./transcript-identity.js";
import { recordComputerFrame } from "./computer-preview.js";
import { parseSessionTrace, type SessionTraceEntry, type SessionTraceEvent } from "./transcript-trace.js";

export { parseSessionTrace, parseSessionTraceLines, type SessionTraceEntry, type SessionTraceEvent, type SessionTraceParse } from "./transcript-trace.js";

// Canonical persisted Markdown path for one session. Keep API serialization and
// cross-task handoffs on the same derivation as the writers in orchestrator/team.
export function sessionTranscriptPath(taskId: string, sessionId: string): string {
  return join(RUNS_DIR, taskId, `${sessionId}.md`);
}

export function sessionTracePath(taskId: string, sessionId: string): string {
  return join(RUNS_DIR, taskId, `${sessionId}.trace.jsonl`);
}

/**
 * **读**一份 run 产物时用的路径：本地没有就回退到 `RUNS_FALLBACK_DIR`（见 paths.ts）。
 *
 * 只有预览实例设了那个变量，其余情况这个函数恒等于原样返回。**写入一律不要过这里**——
 * 回退目录是别人的（主仓的）data/runs，往里写等于篡改真实历史。
 */
export function readableRunPath(path: string): string {
  if (!RUNS_FALLBACK_DIR || existsSync(path)) return path;
  const rel = relative(RUNS_DIR, path);
  // 不在 RUNS_DIR 底下的路径不归这条规则管（别把回退目录当成任意路径的前缀）。
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return path;
  return join(RUNS_FALLBACK_DIR, rel);
}

/** 落一条 trace，返回它领到的记录号与正文位置（实时事件带上同一份）。 */
export function appendSessionTrace(
  taskId: string,
  sessionId: string,
  turnStartedAt: string,
  event: SessionTraceEvent,
  at = new Date().toISOString(),
): { seq: number; textAt: TextAnchor | null } | null {
  const path = sessionTracePath(taskId, sessionId);
  // 号在写盘之前领：写失败了实时那一路照样带着它，页面上那一步不会因为盘坏了变成另一条。
  // 只有这条会话有正式流（单飞那一路）时才带号，见 transcript-identity.ts 的 traceRecord。
  const record = traceRecord(sessionId);
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify({ at, turnStartedAt, ...(record ?? {}), event } satisfies SessionTraceEntry)}\n`);
    if (event.kind !== "run") recordComputerFrame(taskId, sessionId, turnStartedAt, at, event);
  } catch (error) {
    // Trace persistence is diagnostic UI state. A disk failure must not alter the
    // executor's outcome, but it must remain visible to operators.
    console.warn(`[navi] failed to persist session trace ${sessionId}:`, error);
  }
  return record;
}

// 只读尾巴：判据要的那条事件属于**最后一回合**，它一定贴在文件末尾；整份读进来对长会话
// 是白白几 MB。切口那半行 JSON 解析不过，parseSessionTrace 自己会丢掉。
const TRACE_TAIL_BYTES = 256 * 1024;

/**
 * 这一回合的 CLI 到底干没干活 —— 本回合的 trace 里有没有正文 / 工具调用 / 落盘附件。
 *
 * 用处是「崩掉的回合能不能**从中断处**接着说」：干过活就证明 CLI 真的起来了、本回合的
 * 任务书已经在它手里、产出也进了 CLI 自己的会话历史，于是续跑只需要一句「接着做」；
 * 反之（只剩 run/error —— 503 起不来、启动就挂）那条 CLI 会话压根没见过本回合的任务，
 * 对它说「继续」等于什么都没说，必须把任务书整份重发。
 *
 * 判据取 trace 不取 `.md`：trace 每条都带 turnStartedAt，天然按回合分得开；`.md` 里的
 * agent 段没有自己的时间戳，得靠前后段落推，跨轮复用的会话上尤其容易推错。
 */
export async function turnProducedWork(taskId: string, sessionId: string, turnStartedAt: string): Promise<boolean> {
  let raw: string | null;
  try {
    raw = await readTraceTail(taskId, sessionId);
  } catch {
    raw = null;
  }
  // 没有 trace（老会话、产物被清过）、或者这次压根读不出来 = 无从证明它干过活。默认走
  // 「重发整份任务书」那档，那一档在任何上下文状态下都是对的，只是费一点 token。
  if (raw === null) return false;
  return parseSessionTrace(raw).some((entry) => entry.turnStartedAt === turnStartedAt
    && (entry.event.kind === "text" || entry.event.kind === "tool"
      // 没有 path 的 attachment 不算「干过活」:它只是「正文这处引用没存下副本」的交代,
      // 本身不带任何产物(有 path 的那条才是真落了一份东西)。
      || (entry.event.kind === "attachment" && !!entry.event.path)));
}

/**
 * trace 的**尾巴**(最后 TRACE_TAIL_BYTES 字节)。文件不在回 null —— 2026-08-01 之前跑完的
 * 会话压根没有这个文件,那跟「读失败」是两回事,所以其余错误照抛给调用方自己定。
 */
async function readTraceTail(taskId: string, sessionId: string): Promise<string | null> {
  const path = readableRunPath(sessionTracePath(taskId, sessionId));
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const length = Math.min(info.size, TRACE_TAIL_BYTES);
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, info.size - length);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * 这条会话 trace 尾巴里的条目,**原样带着 at / turnStartedAt**。
 *
 * 给的是「每几秒拉一次」的窄出口用的(手机端读不动整份 trace,见 session-waiting.ts 的
 * failedTurnNotices):只读尾巴是因为这类消费者问的都是「这一轮怎么了」,答案一定贴在文件
 * 末尾;切口上那半行 JSON 解析不过,parseSessionTrace 自己会丢掉。文件不在就是没有,
 * **读失败照抛** —— 咽掉的话一次磁盘故障会被读成「什么都没发生」。
 */
export async function readRecentTraceEntries(taskId: string, sessionId: string): Promise<SessionTraceEntry[]> {
  const raw = await readTraceTail(taskId, sessionId);
  return raw === null ? [] : parseSessionTrace(raw);
}

// A non-text interjection in the run timeline — a 你→@agent reply or a 〔系统〕
// continue — is persisted as ONE sentinel line: RS (\x1e, which never occurs in
// agent text) + JSON. JSON keeps it to a single physical line even when the text
// has newlines, so the reload parser can lift it back into its own bubble (with
// the timestamp it carries) instead of letting it bleed into the surrounding
// agent Markdown. Live, the same turn rides its own channel (a user reply shows
// optimistically client-side; a system trace via a `system` event), so both
// surfaces read identically.
export const TURN_SENTINEL = "\x1e";

export function writeTurn(
  out: NodeJS.WritableStream,
  // by:"system" = 这条虽然占的是真人回合（它必须是 user 回合，否则 followUpFrom 护不住
  // 任务原来的终态），但字是后端写的（验证打回、验收冲突交接）。不标的话，「我发的最后
  // 一条追问」那类读端只能看着一模一样的 user 回合瞎猜。
  // level:"notice" = 结算说明（这一轮为什么落成这个状态）。落盘也要带着，否则刷新之后
  // 展示端只剩正文可读，又得回到「按关键词猜语气」那条路上去。
  // aside:true = 任务时间线旁注（appendTaskTimeline 那一路）。同样必须落盘：它跟「继续
  // （从中断处）」那类真回合起点在盘上长得一模一样，而两者的读法正相反——旁注砸在回合
  // 中间纯属偶然，拿它当回合边界就会把一条回复劈成两半（见 shared/src/events.ts）。
  // clientKey / clientKeys:页面发这一句时给的凭据、合进这一句的待发送消息各自的凭据(见 shared/src/session-output.ts 的 ConvSeg)。
  turn: { t: "user" | "system"; agent: AgentType; text: string; by?: "system"; level?: "notice"; aside?: true; notice?: import("@navi/shared/timeline-notice").TimelineNotice; eventKey?: string; answerIds?: string[]; monitorWake?: import("@navi/shared/monitor-wake").MonitorWakeData; resume?: import("@navi/shared/system-resume").SystemResume; clientKey?: string; clientKeys?: string[]; botSchedule?: import("@navi/shared/bot-schedule").BotScheduleTrigger },
  at: string,
  // 先领过号的那种(会话轮换旁注,见 transcript-identity.ts 的 reserveRecord)把号带进来;缺省就现领。
  // 返回这一行的身份,实时事件带上同一份。流没绑定(团队调度台、duet)时不带身份、返回 null。
  identity?: RecordIdentity | null,
): RecordIdentity | null {
  const id = sentinelIdentity(out, identity);
  out.write(`\n${TURN_SENTINEL}${JSON.stringify({ ...turn, at, ...(id ?? {}) })}\n`);
  return id;
}

// Fence where an agent turn ACTUALLY finished (real exec end), so per-turn 用时 in
// the conversation brackets [你→ reply → agent done] instead of [reply → your NEXT
// reply] — i.e. it excludes the idle wait while the agent sat waiting for you.
// Distinct from writeTurn (which fences human/system interjections, not exec ends).
export function writeTurnEnd(out: NodeJS.WritableStream, at: string): void {
  const id = sentinelIdentity(out);
  out.write(`\n${TURN_SENTINEL}${JSON.stringify({ t: "agentEnd", at, ...(id ?? {}) })}\n`);
}

export function writeRunError(out: NodeJS.WritableStream, message: string): void {
  // 诊断块不是一条记录，但它把正文劈开了：后面的正文另起一段（带自己的标记行），否则盘上这段
  // 正文的字数里夹着诊断，实时增量按字数认「盘上有了没有」就对不上。
  closeProse(out);
  const quoted = message.trim().split("\n").map((line) => `> ${line}`).join("\n");
  out.write(`\n> **执行诊断**\n${quoted}\n`);
}

// codex 的原始事件/stderr/诊断落盘路径(每会话每回合一组)。
export function runTracePaths(runDir: string, sessionId: string, turnStart: string) {
  const turn = turnStart.replace(/[^0-9A-Za-z]/g, "");
  const base = join(runDir, `${sessionId}-${turn}`);
  return {
    eventsPath: `${base}.codex-events.jsonl`,
    stderrPath: `${base}.stderr.log`,
    diagnosticsPath: `${base}.diagnostics.json`,
  };
}
