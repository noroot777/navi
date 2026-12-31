// 一条 agent 气泡的执行过程排在正文哪儿、收不收成一块。只认分段和它们的正文长度，不碰配图：
// 网页在这上面配图（web/src/task-detail/turnDocument.ts），服务端在这上面给手机算说法
// （shared/src/conversation/turnProcess.ts），两边折的是同一块。
import { isVisibleExecutionEvent, type ExecutionEvent } from "./executionTrace.ts";
import type { AgentContentSegment } from "./conversationSegments.ts";
import { handsOnPivot, splitTurnSegments } from "./turnFold.ts";

/** 正文中间的一步:这一步的执行事件、这一步交上来的附件卡片,以及它排在正文哪儿。 */
export type TurnStop = {
  id: string;
  /** 这一步之后那段正文在整条正文里的起点。 */
  offset: number;
  events: ExecutionEvent[];
  attachments: string[];
};

export type TurnLayout = {
  /** 全部步骤,按正文顺序。前 `fold.stops` 个属于「执行过程」折叠块。 */
  stops: TurnStop[];
  /**
   * 折叠块:前 `stops` 个步骤、以及偏移 < `offset` 的顶层块收进去。null = 这一回合不折
   * (还在飞、折不出结论、或者折进去一个字都看不见)。
   */
  fold: { stops: number; offset: number } | null;
};

const hasContent = (stop: TurnStop): boolean =>
  stop.attachments.length > 0 || stop.events.some(isVisibleExecutionEvent);

/** `cards`：这几份附件里要铺成卡片的（正文里已经画出来的那几份不铺）。 */
export function turnLayout(
  segments: AgentContentSegment[],
  { live, cards = (paths) => paths }: { live: boolean; cards?: (paths: string[]) => string[] },
): TurnLayout {
  // 每一段正文在整条正文里的起点。
  const starts: number[] = [];
  let length = 0;
  for (const segment of segments) {
    starts.push(length);
    length += segment.markdown.length;
  }
  const stop = (segment: AgentContentSegment, at: number): TurnStop => ({
    id: segment.id,
    offset: starts[at] ?? length,
    events: segment.events,
    attachments: cards(segment.attachments),
  });

  // 跑的时候不折 —— 连「切成过程 / 结论」这一步都不做(见 turnFold)。折叠是个重组动作:
  // 它会把已经说出口、已经露在外面的正文一并收进过程块,跑的中途干这件事,用户正读的内容
  // 说没就没。这一回合收口那一下才折,位置从此不再变。
  const flat = (): TurnLayout => ({ stops: segments.map(stop), fold: null });
  // 它自己还在飞就一律平铺，收口那一下才折。折叠是个**重组**动作（见 splitTurnSegments）：
  // 它把最后一次动手之前的一切 —— 连同已经说出口、已经露在外面的正文 —— 收进「执行过程」块。
  // 跑的过程中干这件事，agent 一说话就收编、下一个工具调用又吐回来，用户正读的内容来回闪。
  // 闸只看**这一条回合**结束没有（会话行的 `endedAt`），不看整个任务停没停：任务往下还有换轮、
  // 就地验证、审查门要走，拿任务状态当闸，讲完的回合会一直摊着不收（用户 2026-09-01 反馈）。
  if (live || segments.some((segment) => segment.events.some((event) => event.kind === "plan"))) return flat();

  // `process` 为空 = 这一回合没得折(没动过手),或者折完一个字都不剩 —— 两种都维持平铺。
  const { process, conclusion } = splitTurnSegments(segments);
  if (!process.length) return flat();
  // 切点常落在**一段之内**:最后一次动手的那几个事件归过程,紧跟着的正文和附件归结论
  // (见 splitTurnSegments)。所以那一段在这里是**两个步骤**,偏移相同。
  const pivot = handsOnPivot(segments);
  // 过程块里排在切点之后的还有一个「记账调用」步骤(splitTurnSegments 并进来的),它没有
  // 正文,所以偏移跟切点那一段同一个。
  const folded = process.map((segment, index) => stop(segment, Math.min(index, pivot)));
  const offset = starts[pivot] ?? length;
  // 折进去一个字都看不见就不折:只有画不出来的后台通知、又没有正文被收进去时,折叠条底下
  // 是一片空白,用户只能对着它猜发生了什么(与上一版 `process.some(可见)` 同一口径)。
  if (offset <= 0 && !folded.some(hasContent)) return flat();
  const rest = conclusion.map((segment, index) => stop(segment, pivot + index));
  return { stops: [...folded, ...rest], fold: { stops: folded.length, offset } };
}

/**
 * 还在飞的那一下，正在发生的是哪一步 —— 最后一个画得出东西的那步，-1 = 还一步都没有。它后面已经在出
 * 正文了就不再是「正在」（`now` 为 false）：同一时刻只有一个「活的」东西(run-4),卡在上游等回话除外。
 */
export function latestStop(stops: readonly TurnStop[], text: string, awaiting: boolean): { index: number; now: boolean } {
  const index = stops.findLastIndex((stop) => stop.events.some(isVisibleExecutionEvent));
  return { index, now: index >= 0 && (awaiting || !text.slice(stops[index]!.offset).trim()) };
}

/** 一步里的事件按「计划」断开：计划自己一张卡，它前后的步骤各成一行。 */
export function planGroups(events: readonly ExecutionEvent[]): ExecutionEvent[][] {
  const groups: ExecutionEvent[][] = [];
  for (const event of events) {
    if (event.kind === "plan" || groups.at(-1)?.[0]?.kind === "plan" || !groups.length) groups.push([event]);
    else groups.at(-1)!.push(event);
  }
  return groups;
}
