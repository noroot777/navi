// 会话 → 手机要画的执行过程：每一回合有几行、每行摆在正文哪儿、说的是哪句话。回合怎么归、步骤怎么切、
// 折不折、怎么说，全走网页那同一份规则（shared/src/conversation/），这里只把结果摊成手机画得出来的样子。
import { createHash } from "node:crypto";
import type { DraftingEvent, Session, TaskStatus } from "@navi/shared";
import { buildConversationItems, type ConversationItem, type PersistedConversation } from "@navi/shared/conversation/conversationModel";
import { awaitingUpstream, segmentHasVisibleContent } from "@navi/shared/conversation/conversationSegments";
import { isVisibleExecutionEvent, type ExecutionEvent } from "@navi/shared/conversation/executionTrace";
import { describeEvent, draftingLabel, executionTone, isFlatStep, liveLabel, mergeRetryRuns, pastSummary, stepIcon, thinkWord, type StepIcon } from "@navi/shared/conversation/executionWords";
import { foldMonitorWakes } from "@navi/shared/conversation/monitorWakeTurns";
import { latestStop, planGroups, turnLayout, type TurnStop } from "@navi/shared/conversation/turnLayout";
import { blockSpans, splitBlock } from "@navi/shared/markdown-images";
import { liveRunActor, runActivityPhase, runActivityTail } from "@navi/shared/run-activity";

/** 正文里的一行执行过程。 */
export type ProcessLine = {
  /** 这一回合里认得出它的名字：`fold` = 收成一块的过程，`now` = 还在跑的那一行，别的是第几步。 */
  id: string;
  /**
   * 摆在正文第几个字之后。只数看得见的字（空格、制表、换行不算）：手机上那份正文是把几段接起来的，
   * 接缝和首尾的空白跟这边不保证一样多。
   */
  chars: number;
  text: string;
  tone?: "error" | "notice";
  /** 此刻正在做的就是它。 */
  live?: true;
  /** 它前面那截正文收在它里面。 */
  folds?: true;
  /** 点开那几行此刻的版本：变了就是里面变了，手机开着的那份要跟上。一行都没有也有版本，只有计划书没有。 */
  rev?: string;
  /** 计划书：全文就是它，没有步骤可点开。 */
  plan?: string;
};

/** 有执行过程的一回合。没有的不列，手机照自己那套排。 */
export type ProcessTurn = {
  id: string;
  sessionId: string;
  /** 会话 .md 里归它的那几段（序号同 parseSessionSpans，含删掉的）：正文，和并进来的那几次哨兵叫醒。 */
  segments: number[];
  /** 一段正文都没有的，排在同一条会话的第几段后面；null = 最前。 */
  after: number | null;
  at: string | null;
  endedAt: string | null;
  lines: ProcessLine[];
};

type RowBody = { event: ExecutionEvent } | { prose: string };
/**
 * 点开以后的一行：一步，或者收进过程里的一段话。`id` = 「它是哪一条记录.到它为止的内容指纹」。前半截认的是
 * 同一步，它自己接着长也不变；整个相同就是到这一行为止一模一样 —— 手机凭它把分几次取回来的几截接起来。
 */
export type ProcessRow = RowBody & { id: string };

export type ProcessStep = { id: string; icon: StepIcon; verb: string; object?: string; tail?: string; mono?: true; more?: true };

export type ProcessOutline = {
  turns: ProcessTurn[];
  /** 头几个回合已经定下来了；从它往后，会话还在跑，可能还会变。 */
  settled: number;
  /** 等它开口的那一段写什么；它已经开口了就没有。 */
  waiting: (now: number) => string | null;
  rows: (turnId: string, lineId: string) => ProcessRow[] | null;
  /** 这一回合每一行点开的那些，挨着排。 */
  turnRows: (turnId: string) => ProcessRow[];
};

type AgentItem = Extract<ConversationItem, { kind: "agent" }>;

const visible = (events: readonly ExecutionEvent[]) => mergeRetryRuns(events.filter((event) => event.kind !== "plan" && isVisibleExecutionEvent(event)));
const eventRows = (events: readonly ExecutionEvent[]): RowBody[] => visible(events).map((event) => ({ event }));

export const digest = (value: unknown) => createHash("sha1").update(JSON.stringify(value)).digest("base64url").slice(0, 10);

/** 说法和参数从这几样来，一样都不能少：派子智能体那一步的参数在 `nativeWork` 里，`detail` 可能是裁短的。 */
const content = (row: RowBody) => "prose" in row ? row.prose : [row.event.kind, row.event.label, row.event.detail, row.event.nativeWork];
/** 是哪一条记录：会话里的号。老记录没有号，拿整条记录当号；展示层自己造的（哨兵叫醒）拿内容。 */
function recordOf(row: RowBody): string {
  if ("prose" in row) return "prose";
  const { kind, entry } = row.event;
  return `${kind}-${entry?.seq ?? digest(entry ?? content(row))}`;
}
function numbered(rows: readonly RowBody[]): ProcessRow[] {
  let before = "";
  return rows.map((row) => {
    const record = recordOf(row);
    before = digest([before, record, content(row)]);
    return { ...row, id: `${record}.${before}` };
  });
}
/** 点开那几行的版本。 */
export const rowsRev = (rows: readonly ProcessRow[]): string => rows.at(-1)?.id ?? "none";

/** 手机点开的那一步，给的是它此刻的样子。列表可能刚往前走过，只认是不是同一条记录；没有了就是没有了，不拿别的顶。 */
export function stepAt(outline: ProcessOutline, turn: string, line: string, id: string): ExecutionEvent | null {
  const record = id.slice(0, id.lastIndexOf("."));
  // 刚收口的那一回合，它可能已经换到别的行里。
  for (const row of [...outline.rows(turn, line) ?? [], ...outline.turnRows(turn)]) {
    if ("event" in row && row.id.slice(0, row.id.lastIndexOf(".")) === record) return row.event;
  }
  return null;
}

export function processOutline(input: {
  persisted: PersistedConversation[];
  sessions: Session[];
  status: TaskStatus;
  drafting: (sessionId: string) => DraftingEvent | null;
}): ProcessOutline {
  const items = foldMonitorWakes(buildConversationItems(input.persisted, input.sessions, []));
  const turns: ProcessTurn[] = [];
  const rows = new Map<string, Map<string, ProcessRow[]>>();
  const seen = new Map<string, number>();
  const drafted = new Set<string>();
  // 一条会话只有最后那颗开着的气泡是「正在生成」的那一回合。
  const lastOpen = new Map(items.flatMap((item) => item.kind === "agent" && !item.endedAt ? [[item.sessionId, item]] : []));
  for (const item of items) {
    const indices = (item.sources ?? []).flatMap((source) => "index" in source ? [source.index] : []);
    if (item.kind === "agent") {
      const drafting = lastOpen.get(item.sessionId) === item ? input.drafting(item.sessionId) : null;
      if (drafting) drafted.add(item.sessionId);
      const { lines, open } = linesOf(item, indices.length > 0, drafting);
      if (lines.length) {
        const id = turnId(item);
        turns.push({
          id, sessionId: item.sessionId, segments: indices, after: indices.length ? null : seen.get(item.sessionId) ?? null,
          at: item.at ?? null, endedAt: item.endedAt ?? null, lines,
        });
        rows.set(id, open);
      }
    }
    if (item.sessionId && indices.length) seen.set(item.sessionId, Math.max(seen.get(item.sessionId) ?? -1, ...indices));
  }
  const running = new Set(input.sessions.flatMap((session) => session.endedAt ? [] : [session.id]));
  const moving = turns.findIndex((turn) => !turn.endedAt && running.has(turn.sessionId));
  return {
    turns, settled: moving < 0 ? Math.max(0, turns.length - 1) : moving, waiting: (now) => waitingText(input, items, drafted, now),
    rows: (turn, line) => rows.get(turn)?.get(line) ?? null,
    turnRows: (turn) => [...rows.get(turn)?.values() ?? []].flat(),
  };
}

/** 从头段的名字来：哨兵叫醒并进来、回合收口都不改它（item.id 会换成最后并进来的那一截的）。 */
const turnId = (item: AgentItem) => (item.segments[0]?.id ?? item.id).replace(/:(?:\d+|fallback)$/, "");

function waitingText(input: Parameters<typeof processOutline>[0], items: ConversationItem[], drafted: ReadonlySet<string>, now: number): string | null {
  if (input.status !== "running" || !runActivityPhase(input.status, runActivityTail(items))) return null;
  const actor = liveRunActor(input.sessions);
  const drafting = actor && !drafted.has(actor.id) ? input.drafting(actor.id) : null;
  if (drafting) return draftingLabel(drafting);
  const since = Date.parse(actor?.turnStartedAt ?? "");
  return thinkWord(Number.isFinite(since) ? now - since : 0);
}

function linesOf(item: AgentItem, hasProse: boolean, drafting: DraftingEvent | null): { lines: ProcessLine[]; open: Map<string, ProcessRow[]> } {
  const live = !item.endedAt;
  const text = item.segments.map((segment) => segment.markdown).join("");
  const { stops, fold } = turnLayout(item.segments, { live });
  const lines: ProcessLine[] = [];
  const open = new Map<string, ProcessRow[]>();
  const put = (line: Omit<ProcessLine, "rev">, bodies: readonly RowBody[]) => {
    const rows = numbered(bodies);
    lines.push({ ...line, ...(line.plan === undefined ? { rev: rowsRev(rows) } : {}) });
    open.set(line.id, rows);
  };
  const place = placer(text);
  const past = (events: ExecutionEvent[]) => ({ text: pastSummary(events), ...toneOf(events) });

  if (fold || !hasProse) {
    // 正文只在执行过程里留着（.md 里没有）的那种回合，手机没有正文可摆，整段收进一行。
    const inside = fold ? stops.slice(0, fold.stops) : stops;
    const events = inside.flatMap((stop) => stop.events).filter(isVisibleExecutionEvent);
    const until = fold?.offset ?? text.length;
    if (fold || (events.length && text.trim() && !live)) {
      put({ id: "fold", chars: fold ? place(until, "before") : 0, ...past(events), folds: true }, foldRows(inside, text, until));
      return { lines, open };
    }
  }

  const awaiting = live && awaitingUpstream(item.segments.filter(segmentHasVisibleContent));
  const latest = latestStop(stops, text, awaiting);
  const sofar = () => stops.flatMap((stop) => eventRows(stop.events));
  stops.forEach((stop, index) => {
    const groups = planGroups(stop.events);
    const tail = groups.findLastIndex((events) => !events[0]?.plan && events.some(isVisibleExecutionEvent));
    groups.forEach((events, group) => {
      const plan = events[0]?.plan;
      const id = group ? `${index}.${group}` : `${index}`;
      const chars = place(stop.offset, "after");
      if (plan) { if (plan.text.trim()) put({ id, chars, text: "计划", plan: plan.text }, []); return; }
      const shown = events.filter(isVisibleExecutionEvent);
      if (!shown.length) return;
      // 还在跑的那一行点开是这一回合到目前为止的每一步；正在生成的那一步另起一行，它自己就退回成一步。
      if (live && index === latest.index && group === tail && !drafting) {
        put(latest.now ? { id: "now", chars, text: liveLabel(shown, awaiting), ...toneOf(shown), live: true } : { id: "now", chars, ...past(shown) }, sofar());
      } else put({ id, chars, ...past(shown) }, eventRows(events));
    });
  });
  if (live && drafting) put({ id: "now", chars: place(text.length, "after"), text: draftingLabel(drafting), live: true }, sofar());
  return { lines, open };
}

const toneOf = (events: readonly ExecutionEvent[]) => {
  const tone = executionTone(events);
  return tone ? { tone } : {};
};

/** 折叠块点开：步骤和收进来的话照原来的先后排。 */
function foldRows(stops: readonly TurnStop[], text: string, until: number): RowBody[] {
  return stops.flatMap((stop, index) => {
    const prose = text.slice(stop.offset, Math.max(stop.offset, Math.min(until, stops[index + 1]?.offset ?? until))).trim();
    return [...eventRows(stop.events), ...(prose ? [{ prose }] : [])];
  });
}

/** 正文偏移 → 手机上的位置。劈在一块中间的挪到这一块的边上，跟网页一样不劈开（见 markdownLayout）。 */
function placer(text: string): (offset: number, side: "before" | "after") => number {
  let at = 0;
  let count = 0;
  let blocks: [number, number][] | undefined;
  return (offset, side) => {
    let to = offset;
    if (offset > 0 && offset < text.length && !/\n[ \t]*\n[ \t]*$/.test(text.slice(Math.max(0, offset - 200), offset))) {
      const block = splitBlock(blocks ??= blockSpans(text), offset);
      if (block) to = side === "before" ? block[0] : block[1];
    }
    if (to < at) { at = 0; count = 0; }
    for (; at < to; at += 1) if (!" \t\n\r".includes(text[at]!)) count += 1;
    return count;
  };
}

export function processStep(event: ExecutionEvent): Omit<ProcessStep, "id"> {
  const view = describeEvent(event);
  return {
    icon: stepIcon(view), verb: view.verb,
    ...(view.object ? { object: view.object } : {}),
    ...(view.tail ? { tail: view.tail } : {}),
    ...(view.mono ? { mono: true as const } : {}),
    ...(isFlatStep(view) ? {} : { more: true as const }),
  };
}

export function processStepDetail(event: ExecutionEvent): { fields: [string, string][]; raw: string | null } {
  const view = describeEvent(event);
  return { fields: view.fields, raw: view.raw ?? null };
}
