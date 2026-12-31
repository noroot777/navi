import type { TaskListItem } from "@navi/shared";
import type { TaskMemoTodoItem } from "@navi/shared/task-memo";
import type { TaskMergeConflict } from "@navi/shared/merge-conflict";
import { prerequisiteStepText } from "@navi/shared/prerequisites";
import {
  deriveTaskStatusIndicator, openConflict, phraseTone, phraseWord, questionOf, TASK_LOOK, waitsOnPrerequisites,
  type PhraseTone, type TaskMark, type TaskStatusIndicator,
} from "@navi/shared/task-look";
import { conflictLastTry } from "./conflictCopy.ts";
import { awaitsRuling, spreadBucket, type SpreadBucket } from "./taskAttention.ts";

// 行首是哪一档、行尾那两三个字怎么说，判据本体在 shared/src/task-look.ts（手机读的也是那一份），原样转出。
export { deriveTaskStatusIndicator, TASK_LOOK, type PhraseTone, type TaskMark, type TaskStatusIndicator } from "@navi/shared/task-look";

// 一条任务「现在怎么样」的唯一出处：侧栏行首画什么、指上去说什么、行尾那两三个字、算进
// 顶上筛选的哪一颗 —— 全从 taskLook 一处取。从前行首那颗点（useTaskReadState）和顶上那排
// 点（spreadBucket）各判各的：在跑的行是灰色呼吸点、顶上「在跑」却是靛蓝；失败的行看过一眼
// 就塌成跟已验收一样的灰环，顶上照旧把它算进「需要你处理」。两边对不上，人就不知道该信哪个。
//
// 颜色不追求跟顶上一一对应：行首说的是「这一条现在怎么样」，顶上说的是「归哪一档」。
// 失败（红点）、做完没验收（蓝灰实心点）都归琥珀色的「需要你处理」；验收过没看（绿点）归青色的
// 「验收完成」。要它们一一对上就得改顶上那排保留项的颜色，那排不动。

function conflictDetail(conflict: TaskMergeConflict): string {
  const last = conflictLastTry(conflict);
  return `和 ${conflict.targetBranch} 有冲突，${conflict.conflictFiles.length} 个文件${last ? `；${last}` : ""}`;
}

/** 名下一条派出去的任务此刻的样子（只取往上带要用的那几样）。 */
export type DispatchedState = { indicator: TaskStatusIndicator; word: string; title: string };

export function dispatchedStateOf(task: TaskListItem, workers: TaskListItem[] = []): DispatchedState | null {
  const indicator = deriveTaskStatusIndicator(task, workers);
  const word = phraseWord(task, workers, indicator);
  return indicator && word ? { indicator, word, title: task.title || "未命名任务" } : null;
}

/**
 * 名下派出去的任务（Task.dispatchedBy，整棵往下）往上带到父任务行尾的那几档，排前面的压过排后面的。
 *
 * 派它的那条大多早就 done 了：收起来就看不出名下还在跑、在问你、摔了。只往行尾带，不动它自己那颗
 * 圆点 —— 圆点说它自己，行尾那颗子任务图标说名下（见 belowSignal）。名下做完没验收的也带上来，排最后：
 * 侧栏只画最外层那条，子孙不展开，不带上来就没处看得出底下还有章没盖。
 */
const ROLL_UP: readonly TaskStatusIndicator[] = ["attention", "error", "stalled", "active", "working", "queued", "waiting", "unaccepted"];

function rollUpRank(indicator: TaskStatusIndicator | null): number {
  const at = indicator ? ROLL_UP.indexOf(indicator) : -1;
  return at < 0 ? ROLL_UP.length : at;
}

/** 名下整棵里最该被看见的那一条（ROLL_UP 之外的不往上带）；没有就是 null。同档取先来的那条。 */
export function dispatchedRollUp(states: readonly (DispatchedState | null)[]): DispatchedState | null {
  let best: DispatchedState | null = null;
  for (const state of states) {
    if (state && rollUpRank(state.indicator) < rollUpRank(best?.indicator ?? null)) best = state;
  }
  return best;
}

// 名下带上来的那一条不写字，只给行尾那颗子任务图标上色（圆点说它自己，图标说名下）：在跑、等哨兵、
// 跑验收检查、排队、等开工都是机器自己的事，主色、会跳，跟「运行中」那颗圆点同一个读法；轮到你的
// 琥珀、出事的红，都不跳；做完没验收的主色、不跳（同那颗靛蓝环：干完了，等你盖章）。哪一条、到底在
// 等什么，指上去那半句里有。
const BELOW_BUSY: readonly TaskStatusIndicator[] = ["active", "working", "queued", "waiting"];

export type BelowTone = "busy" | "ask" | "bad" | "open";

/** 名下带上来的那一条：图标画成哪种颜色，指上去说什么。 */
export type BelowSignal = { tone: BelowTone; tip: string };

function belowSignal(state: DispatchedState): BelowSignal {
  return {
    tone: BELOW_BUSY.includes(state.indicator) ? "busy" : state.indicator === "unaccepted" ? "open" : phraseTone(state.indicator) ?? "busy",
    tip: `子任务「${state.title}」${state.word}`,
  };
}

/** 团队调度台行尾那句短语（它不画圆点，靠这句说它自己）。tip 是指着它时多给的那半句。 */
export type TaskPhrase = { word: string; tone: PhraseTone; tip: string };

export type TaskLook = {
  indicator: TaskStatusIndicator | null;
  mark: TaskMark | null;
  /** 指着记号时那句话；mark 为 null 时为空串。 */
  say: string;
  /** 算进顶上那排筛选的哪一颗。判据本体是 lib/taskAttention 的 spreadBucket。 */
  bucket: SpreadBucket;
  /** 行尾那两三个字（等什么）。只有明着等你答复 / 裁定、前置齐了却开不了工、或做完了却和目标分支有冲突时才有。 */
  word: string | null;
  /** 指着那两三个字时多给的半句（问题本身 / 开不了工的原因 / 和谁冲突）。 */
  detail: string | null;
  /** 它自己此刻怎么样的一句短语。团队调度台那一行不画圆点，靠它说。 */
  phrase: TaskPhrase | null;
  /** 名下派出去的任务带上来的那一条（只给图标上色，不写字），见 dispatchedRollUp。 */
  below: BelowSignal | null;
  /** 我在这个任务上还没勾掉的待办（备忘里记的，见 withMemoTodos）。null = 没有。 */
  todo: TodoTag | null;
};

const DETAIL_MAX = 60;

/** 「等着开工」具体在等什么：前置没站齐就说前置，否则照服务端那句（同组名额满了、分组暂停着…）。 */
function waitingSay(task: TaskListItem): string {
  const resolving = task.prerequisites?.prerequisites.find((link) => link.step === "resolving");
  if (resolving) return `前置「${resolving.title}」${prerequisiteStepText(resolving)}`;
  if (waitsOnPrerequisites(task)) return "在等前置任务";
  return task.prerequisites?.holdup ?? TASK_LOOK.waiting.say;
}

export function taskLook(
  task: TaskListItem,
  workers: TaskListItem[] = [],
  unread = false,
  /** 名下派出去的任务里最该被看见的那一条，见 dispatchedRollUp。 */
  dispatched: DispatchedState | null = null,
): TaskLook {
  const indicator = deriveTaskStatusIndicator(task, workers, unread);
  const row = indicator ? TASK_LOOK[indicator] : null;
  const mark = row?.mark ?? null;
  const asked = indicator === "attention" ? questionOf(task, workers) : null;
  const ruling = indicator === "attention" && !asked && awaitsRuling(task);
  const blocked = indicator === "attention" && !asked && !ruling ? task.prerequisites?.blocked ?? null : null;
  const conflict = indicator === "unaccepted" ? openConflict(task) : null;
  const question = asked ?? blocked ?? (conflict && conflictDetail(conflict));
  const oneLine = question?.replace(/\s+/g, " ").trim() ?? "";
  const detail = oneLine ? (oneLine.length > DETAIL_MAX ? `${oneLine.slice(0, DETAIL_MAX)}…` : oneLine) : null;
  const say = row ? (indicator === "waiting" ? waitingSay(task) : row.say) : "";
  const own = phraseWord(task, workers, indicator);
  const phrase: TaskPhrase | null = own ? { word: own, tone: conflict ? "ask" : phraseTone(indicator), tip: detail ?? say } : null;
  return {
    indicator,
    mark,
    say: mark ? say : "",
    bucket: spreadBucket(task, workers),
    word: asked ? "等你答复" : ruling ? "等你裁定" : blocked ? "开不了工" : conflict ? "有冲突" : null,
    detail,
    phrase,
    below: dispatched ? belowSignal(dispatched) : null,
    todo: null,
  };
}

/** 行尾那枚「N 待办」标签：几条，指上去念哪几行。 */
export type TodoTag = { count: number; lines: readonly string[] };

/** 挂到一行上的一条待办。`from` = 记在名下哪条子任务上（记在这一行自己身上的没有）。 */
export type MemoTodoLine = TaskMemoTodoItem & { from?: string };

const TODO_TIP_LINES = 3;
const TODO_TIP_MAX = 40;
const TODO_FROM_MAX = 16;

const clip = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

/** 几条待办 → 那枚标签；一条都没有就是 null。记在子任务上的，念的时候先说是哪条。 */
export function memoTodoTag(todos: readonly MemoTodoLine[]): TodoTag | null {
  if (!todos.length) return null;
  const lines = todos.slice(0, TODO_TIP_LINES).map((item) =>
    `${item.from ? `「${clip(item.from, TODO_FROM_MAX)}」` : ""}${clip(item.text, TODO_TIP_MAX)}`);
  if (todos.length > TODO_TIP_LINES) lines.push(`还有 ${todos.length - TODO_TIP_LINES} 条`);
  return { count: todos.length, lines };
}

/**
 * 把备忘里还没勾掉的待办挂到这一行上：行尾一枚「N 待办」标签，指上去念前几条。
 *
 * 待办是**你自己**欠这个任务的事，跟 agent 干到哪了是两条轴，所以行首那颗记号、indicator、
 * bucket 一样都不动（用户 2026-12-01：圆点不要动）：顶上的筛选、首页「等你处理」、往上带的
 * 那一套照旧只看任务本身。
 */
export function withMemoTodos(look: TaskLook, todos: readonly MemoTodoLine[] | undefined): TaskLook {
  const todo = memoTodoTag(todos ?? []);
  return todo ? { ...look, todo } : look;
}
