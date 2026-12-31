// 「顾问」：同类问题熔断、执行者驳回审查意见、或者用户点了「请顾问看方向」时，由另一个执行器先判断方向。
//
// 它回答的不是「这条意见怎么改」，而是「现在在做的是不是用户要的」。结论交给谁定只看一件事：**选哪个，
// 用户用起来有没有区别**（`adviceDecider`）。没区别的由顾问定、直接往下走，用户事后可以推翻；有区别的由用户
// 定，而且要写成用户看得懂的选择（`AdviceChoice`）。服务端实现在 server/src/advice/。
import type { DispatchSuggestionBase } from "./dispatch-suggestion.ts";
import type { AgentType } from "./index.ts";
import type { FreeReviewDisputeResolution } from "./free-workflow.ts";

/** 因为什么问的：同类问题熔断 / 执行者驳回 / 用户手动请 / 问过之后同一问题又熔断（这一种不起顾问，直接问用户）。 */
export type ReviewAdviceTrigger = "breaker" | "dispute" | "manual" | "recurred";

/**
 * running = 顾问的回合在跑（或正要起）；awaiting_user = 等用户选；decided = 定下来了（`decidedBy` 说谁定的，
 * null = 顾问判断不了，照没有顾问时的流程走）；failed = 没起来 / 超时 / 没交卷；stopped = 被停下；
 * superseded = 还没轮到它，任务已经换了方向。failed 和 stopped 都停下来等用户（再请一次，或者按意见修复），原因在 `endedNote`。
 */
export type ReviewAdviceStatus = "running" | "awaiting_user" | "decided" | "failed" | "stopped" | "superseded";

export const REVIEW_ADVICE_CONCLUSIONS = [
  "incomplete", "wrong_approach", "requirement", "out_of_scope", "undecided", "unfounded",
] as const;
/**
 * 没修全 / 做法不对 / 需求该调整 / 超出本任务范围 / 判断不了；外加只在看执行者驳回时有的一种：
 * unfounded = 审查那条意见本身不成立（执行者说得对）。
 */
export type ReviewAdviceConclusion = typeof REVIEW_ADVICE_CONCLUSIONS[number];

export const REVIEW_ADVICE_CONCLUSION_LABELS: Record<ReviewAdviceConclusion, string> = {
  incomplete: "没修全",
  wrong_approach: "做法不对",
  requirement: "需求该调整",
  out_of_scope: "超出本任务范围",
  undecided: "判断不了",
  unfounded: "审查意见不成立",
};

export const REVIEW_ADVICE_IMPACTS = ["effect", "scope", "risk", "effort"] as const;
/** 用户用起来的区别在哪：功能效果 / 做多做少 / 数据或安全风险 / 要用户付出操作。 */
export type ReviewAdviceImpact = typeof REVIEW_ADVICE_IMPACTS[number];

/** 给用户的一个选项。三段都是写给没读过代码的人看的。 */
export interface AdviceChoice {
  /** 选什么（按钮上的字）。 */
  label: string;
  /** 你会看到什么变化。 */
  sees: string;
  /** 你会失去什么。 */
  loses: string;
  /** 选它之后不再改代码，到此为止；不补话的话也不叫醒执行者。 */
  stop?: boolean;
  /** 看执行者驳回时才有：选它等于哪一档裁定。 */
  resolution?: FreeReviewDisputeResolution | null;
  /** 选它就要另开的那条任务：选下的那一刻挂到回复框顶上，用户按「派出去」就开工（server/src/advice/carve.ts）。 */
  dispatch?: AdviceDispatch;
}

/** `base`：从哪开工，同「可以派出去的活」（dispatch-suggestion.ts）。 */
export interface AdviceDispatch {
  title: string;
  /** 完整说明：接手的看不到这条任务的对话。 */
  body: string;
  base: DispatchSuggestionBase;
}

/** 摆给用户的那道选择题。 */
export interface AdviceQuestion {
  /** 要定的是什么事，一两句人话。 */
  summary: string;
  /** 来龙去脉，一行一件（问过又熔断时：这次还在的问题、顾问当时的建议、执行者的态度）。 */
  context?: string[];
  choices: AdviceChoice[];
  /** 推荐第几个（从 1 起）。 */
  recommended: number;
  recommendReason: string;
}

export const ADVICE_CHOICES_MIN = 2;
export const ADVICE_CHOICES_MAX = 4;
/** 三段的字数上限：拼成一条候选答案要放得进提问的单条上限（MAX_QUESTION_OPTION_LEN）。 */
export const ADVICE_CHOICE_LIMITS = { label: 30, sees: 70, loses: 70 } as const;

/** 另开的那条任务的标题上限：框顶一行放得下。 */
export const ADVICE_DISPATCH_TITLE_LIMIT = 40;

/** 顾问交的卷。前三段先问需求，后面才谈实现。 */
export interface ReviewAdviceSubmission {
  /** 用户真正想得到什么。 */
  need: string;
  /** 现在的做法是不是在追一个用户没要求的保证。 */
  unrequested: string;
  /** 需求稍微改一下，这类问题能不能整个消失。 */
  dissolve: string;
  basis: string;
  next: string;
  /** 没修全：全部同类位置。 */
  sites: string[];
  /** 做法不对：替代做法。 */
  alternative: string | null;
  userImpact: ReviewAdviceImpact[];
  /** 写给用户的一句话结论。 */
  summary: string;
}

export const REVIEW_ADVICE_STANCES = ["adopt", "partial", "reject"] as const;
/** 执行者修之前的表态：采纳 / 部分采纳 / 拒绝。 */
export type ReviewAdviceStanceKind = typeof REVIEW_ADVICE_STANCES[number];
export const REVIEW_ADVICE_STANCE_LABELS: Record<ReviewAdviceStanceKind, string> = {
  adopt: "采纳", partial: "部分采纳", reject: "拒绝",
};

export interface ReviewAdviceStance {
  kind: ReviewAdviceStanceKind;
  summary: string;
  /** 拒绝 / 部分采纳时必有：依据，和打算怎么改。 */
  reason: string | null;
  plan: string | null;
  at: string;
}

/** 这次顾问之后第一轮审查的结果，拿来看顾问准不准。现算，不另存。 */
export interface ReviewAdviceAftermath {
  runId: string;
  round: number;
  conclusion: "verified" | "verify_failed";
  /** 顾问看过的那个问题在这一轮里又被报了。 */
  recurred: boolean;
}

export interface ReviewAdvice {
  id: string;
  taskId: string;
  trigger: ReviewAdviceTrigger;
  status: ReviewAdviceStatus;
  /** 针对哪条审查链的第几轮；手动请、又没有审查时为 null。 */
  runId: string | null;
  round: number | null;
  /** 顾问那一轮跑在哪条会话上（一次询问一条，起跑前就定好）；还没起、或者根本不起的为 null。会话里它说的话按这个归。 */
  sessionId: string | null;
  /** 看的是哪几个反复出现的问题（谱系的起点，`<链序>.<轮>.<条>`）。 */
  lineages: string[];
  /** recurred：上一次顾问记录。 */
  previousId: string | null;
  /** 手动请时用户写的话。 */
  userNote: string | null;
  advisor: { agentType: AgentType; executorId: string | null; model: string | null; reasoningEffort: string | null } | null;
  conclusion: ReviewAdviceConclusion | null;
  submission: ReviewAdviceSubmission | null;
  question: AdviceQuestion | null;
  decidedBy: "advisor" | "user" | null;
  decidedAt: string | null;
  /** 用户选了第几个（从 1 起）；自己写了答复、没照选项答时为 null，原话在 `userReply`。 */
  chosen: number | null;
  userReply: string | null;
  /** 用户选了到此为止：只记下决定（和会话正文里那句答复），没有叫醒执行者。 */
  quiet: boolean;
  /** 看驳回时顾问（或用户）下的裁定。 */
  resolution: FreeReviewDisputeResolution | null;
  stance: ReviewAdviceStance | null;
  /** 用户推翻了顾问定的那个结论。 */
  overturned: { at: string; note: string | null } | null;
  /** 顾问替用户定的这一个此刻还作数，可以推翻：没被推翻过，后面也没有别的决定（或正等用户定的）取代它。 */
  overturnable: boolean;
  /** 没问成、之后任务也没再跑过：再请一次就是接着这一次问，当时写的话（`userNote`）也接着用。 */
  retryable: boolean;
  aftermath: ReviewAdviceAftermath | null;
  endedNote: string | null;
  createdAt: string;
  finishedAt: string | null;
}

/** 顾问设置：谁来当顾问。没设 = 完全走没有顾问的流程。 */
export interface ReviewAdvisorSetting {
  agentType: AgentType;
  executorId: string | null;
  /** 执行器显示名；对不上就 null。 */
  executorLabel: string | null;
  model: string | null;
  reasoningEffort: string | null;
  updatedAt: string;
}

/**
 * 谁来定。需求该调整、超出范围一律用户定（执行者和顾问意见一致也不行）；其余看用户用起来有没有区别；
 * 判断不了就谁都不定，回到没有顾问时的流程。
 */
export function adviceDecider(input: {
  conclusion: ReviewAdviceConclusion; userImpact: readonly ReviewAdviceImpact[];
}): "advisor" | "user" | null {
  if (input.conclusion === "undecided") return null;
  if (input.conclusion === "requirement" || input.conclusion === "out_of_scope") return "user";
  return input.userImpact.length ? "user" : "advisor";
}

/** 一个选项写成一句候选答案：提问卡上点它就是这句话。 */
export function adviceChoiceText(choice: AdviceChoice): string {
  const open = (text: string) => text.replace(/[。；;.\s]+$/, "");
  return `${open(choice.label)}。你会看到：${open(choice.sees)}；你会失去：${open(choice.loses)}`;
}

/** 选的是到此为止、一个字都没补。补了话的不算：那可能是新要求，到哪为止以他的话为准。 */
export function stopsAlone(question: AdviceQuestion | null, chosen: number | null, text: string | null): boolean {
  const choice = chosen === null ? undefined : question?.choices[chosen - 1];
  return !!choice?.stop && adviceChoiceText(choice) === text?.trim();
}

/** 提问卡的题面：要定什么 + 来龙去脉 + 推荐哪个、为什么。 */
export function adviceQuestionText(question: AdviceQuestion): string {
  const pick = question.choices[question.recommended - 1];
  return question.summary + (question.context?.length ? `\n\n${question.context.map((line) => `- ${line}`).join("\n")}` : "")
    + (pick ? `\n\n建议选「${pick.label}」：${question.recommendReason}` : "");
}
