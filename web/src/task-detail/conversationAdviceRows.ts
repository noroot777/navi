import type { ReviewAdvice } from "@navi/shared/review-advice";
import type { ConversationItem } from "./conversationModel.ts";
import type { ConversationDebateFeedRow } from "./conversationDebateRows.ts";

/**
 * 一次请顾问，折成会话里的一行（一颗气泡，见 AdviceBubble）。
 *
 * 展开前它散在好几处：`已请顾问…`、顾问那条会话里的提示词和它说的话、`顾问（x）的判断：…`、隔了一整轮之后
 * 执行者的表态、你推翻它的那一句。这些都带着是哪一次（旁注的 `adviceId`、会话的角色是 advisor），所以**不看挨不
 * 挨着，按哪一次归**，都收进第一条出现的那个位置。
 *
 * 没有任何一条可认的（顾问看过之后同一问题又熔断：不起顾问、不写旁注，直接摆题；刚要起、话还没到）按它的
 * 时刻插进去。配不上记录的（只读视图没有传、还没读到）照样折成一颗，原文在里面就地摊开，不丢一条。
 */
export type ConversationAdviceRow = {
  kind: "advice-lane";
  id: string;
  items: ConversationItem[];
  advice: ReviewAdvice | null;
  startedAt: string | null;
  endedAt: string | null;
  /** 气泡下面那一行：接下来还要你知道的（修复没有自动开始、没能交给执行者……）。平常那几句（已经交给执行者了）不写。 */
  after: string[];
};

type EventItem = Extract<ConversationItem, { kind: "event" }>;

const RULING_ASK = /^顾问(?:（|这次没有给出判断|的判断没能生效)/;
const ADVISOR_RULED = /^顾问裁定第/;
const HANDOFF = /^【顾问看过这条任务的方向[^】]*】（顾问记录\s*([^\s）]+)/;
const SNAG = /^顾问看完之后，/;
const NOT_LIVE = /^顾问的判断没能生效/;
const VERDICT = /^顾问(?:（[^）]*）的判断|这次没有给出判断)：/;
/** 会话文件里的时刻和记录落库的时刻不是同一只表掐的，差这么多以内算同时。 */
const CLOCK_SLACK = 1_500;

const plain = (item: EventItem) => item.text.replace(/^〔系统〕/, "").trim();
const itemAt = (item: ConversationItem) => item.at ?? null;
const itemEnd = (item: ConversationItem) => item.kind === "agent" ? item.markerEndedAt ?? item.endedAt ?? item.at ?? null : item.at ?? null;

function rowAt(row: ConversationDebateFeedRow): string | null {
  if (row.kind === "item") return itemAt(row.item);
  return row.startedAt || (row.items[0]?.at ?? null);
}

/** 接下来怎么走那几句里，平常照走的不写；要你动手、或者没走成的才留。 */
const ROUTINE = /^(?:已经交给执行者去改|随修复一起交给执行者|修复照常进行|照报告继续修|可以再请一次|选哪|$)/;

function afterText(item: EventItem, advice: ReviewAdvice | null): string | null {
  const text = plain(item);
  if (SNAG.test(text) || NOT_LIVE.test(text)) return text.split("\n")[0]!;
  if (item.notice?.kind === "review.dispute" || !VERDICT.test(text)) return null;
  const failed = `顾问这次没有给出判断：${advice?.endedNote ?? ""}。`;
  const rest = (advice?.endedNote && text.startsWith(failed) ? text.slice(failed.length) : text.split("\n").slice(1).join("\n"))
    .replace(/选哪种做法你用起来没有区别[\s\S]*$/, "").replace("，也可以再请顾问看一次", "").trim();
  return ROUTINE.test(rest) ? null : rest;
}

export function conversationAdviceRows(
  rows: ConversationDebateFeedRow[],
  options?: { advices?: readonly ReviewAdvice[] | null },
): ConversationDebateFeedRow[] {
  const advices = options?.advices ?? [];
  const byId = new Map(advices.map((advice) => [advice.id, advice]));
  const lanes = new Map<string, ConversationAdviceRow>();
  const out: ConversationDebateFeedRow[] = [];
  /** 没有记录可配时，此刻正在说的是哪一次（`已请顾问` 那句给的，或者一段认不出是哪一次的顾问发言）。 */
  let current: string | null = null;

  /** 某一刻顾问在看的是哪一次。 */
  const askedAt = (at: string | null, match: (advice: ReviewAdvice) => boolean = () => true): string | null => {
    const moment = at ? Date.parse(at) + CLOCK_SLACK : Number.POSITIVE_INFINITY;
    return advices.findLast((advice) => advice.trigger !== "recurred" && match(advice) && Date.parse(advice.createdAt) <= moment)?.id ?? null;
  };

  const ownerOf = (item: ConversationItem): string | null => {
    if (item.kind === "event") {
      const { notice } = item;
      if ((notice?.kind === "receipt" || notice?.kind === "alert") && notice.adviceId) return notice.adviceId;
      if (notice?.kind === "review.dispute" && RULING_ASK.test(plain(item))) {
        return askedAt(itemAt(item), (advice) => advice.trigger === "dispute" && advice.round === notice.round && (!notice.runId || advice.runId === notice.runId)) ?? current;
      }
      if (ADVISOR_RULED.test(plain(item))) return askedAt(itemAt(item), (advice) => advice.trigger === "dispute") ?? current;
    }
    if (item.kind === "user" && item.bySystem) {
      const handed = HANDOFF.exec(item.text.trim())?.[1];
      if (handed) return handed;
    }
    if (item.sessionRole !== "advisor") return null;
    return askedAt(itemAt(item)) ?? current ?? `session:${item.id}`;
  };

  const laneFor = (key: string, at: string | null): ConversationAdviceRow => {
    const known = lanes.get(key);
    if (known) return known;
    const lane: ConversationAdviceRow = {
      kind: "advice-lane", id: `advice-lane:${key}`, items: [], advice: byId.get(key) ?? null, startedAt: at, endedAt: at, after: [],
    };
    lanes.set(key, lane);
    out.push(lane);
    return lane;
  };

  for (const row of rows) {
    const owner = row.kind === "item" ? ownerOf(row.item) : null;
    if (row.kind !== "item" || !owner) {
      out.push(row);
      continue;
    }
    const { item } = row;
    // 先听到它说话、后面才有一句带身份的（熔断那种起头没有旁注）：同一次，并进去。
    const loose = current?.startsWith("session:") && !lanes.has(owner) && !byId.has(owner) ? lanes.get(current) : undefined;
    if (loose) lanes.set(owner, loose);
    const lane = laneFor(owner, itemAt(item));
    lane.items.push(item);
    lane.endedAt = itemEnd(item) ?? lane.endedAt;
    const after = item.kind === "event" ? afterText(item, lane.advice) : null;
    if (after) lane.after.push(after);
    current = item.kind === "event" && VERDICT.test(plain(item)) ? null : owner;
  }

  if (!rows.length) return out;
  for (const advice of advices) {
    if (lanes.has(advice.id)) continue;
    // 执行者刚驳回、这一轮还没收完：顾问还没开始看。没轮到它任务就换了方向的，没有可说的。
    if (!advice.conclusion && !advice.question && (advice.trigger === "dispute" || advice.status === "superseded")) continue;
    const lane: ConversationAdviceRow = {
      kind: "advice-lane", id: `advice-lane:${advice.id}`, items: [], advice, startedAt: advice.createdAt, endedAt: advice.finishedAt ?? advice.createdAt, after: [],
    };
    const before = out.findIndex((row) => (rowAt(row) ?? "") > advice.createdAt);
    if (before < 0) out.push(lane);
    else out.splice(before, 0, lane);
  }
  return out;
}
