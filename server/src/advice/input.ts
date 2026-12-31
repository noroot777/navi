// 顾问交卷（submit_advice）与执行者表态（respond_advice）的入参校验：形状不对、少一段依据、选择题写得用户看
// 不懂，都当场退回并逐条说改什么 —— 同一回合改完再交即可。进了库的一定是能直接拿来用的。
import type { FreeReviewDisputeResolution } from "@navi/shared";
import {
  ADVICE_DISPATCH_TITLE_LIMIT, REVIEW_ADVICE_CONCLUSIONS, REVIEW_ADVICE_IMPACTS, REVIEW_ADVICE_STANCES, adviceDecider,
  type AdviceChoice, type AdviceDispatch, type AdviceQuestion, type ReviewAdviceConclusion, type ReviewAdviceImpact, type ReviewAdviceStanceKind,
  type ReviewAdviceSubmission,
} from "@navi/shared/review-advice";
import { checkAdviceQuestion, choiceQuestionRejection } from "../choice-question-check.js";
import { plainSummaryOf } from "../free-review-dispute.js";

const FIELD_CAP = 4_000;
const MAX_SITES = 60;

export class AdviceRejection extends Error {
  constructor(readonly problems: string[], message: string) { super(message); }
}

/** 执行器把数组、对象参数当字符串传过来并不罕见，读得懂就收。 */
function structured(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try { return JSON.parse(raw); } catch { return raw; }
}

const textOf = (raw: unknown, cap = FIELD_CAP): string => (typeof raw === "string" ? raw.trim().slice(0, cap) : "");
const listOf = (raw: unknown): string[] => {
  const value = structured(raw);
  return Array.isArray(value) ? value.map((item) => textOf(item, 600)).filter(Boolean).slice(0, MAX_SITES) : [];
};

const RESOLUTIONS: readonly FreeReviewDisputeResolution[] = ["upheld", "withdrawn", "deferred"];

/** 选它就要另开的那条任务。没写是 undefined；写了一半的照样收进来，由 `dispatchProblems` 说缺什么。 */
function dispatchOf(raw: unknown): AdviceDispatch | undefined {
  const value = structured(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  // 要转出去的多半是这条任务还没合入的代码里的事：没说从哪开工就接着它的代码。
  return { title: textOf(input.title, 400).replace(/\s+/g, " "), body: textOf(input.body, 20_000), base: input.base === "trunk" ? "trunk" : "here" };
}

/** 「……另开任务」「……转出去」：按标点分句认，同一句里带着「不」的不算。产品本身就在讲任务，光有「新任务」「子任务」不算。 */
const MOVES_OUT = /另开|另起|另派|另建|单独开|(?:转|拆|派)出去|(?:转|拆)(?:成|为|到|给)?.{0,4}任务|派(?:一)?(?:个|条)?子?任务|独立任务/;
const movesOut = (label: string): boolean => label.split(/[，。；、,;]/).some((part) => MOVES_OUT.test(part) && !/不|别|无需/.test(part));

function dispatchProblems(choice: AdviceChoice, label: string): string[] {
  // 转成独立任务的那一档，裁下去就建好并开工了。
  if (choice.resolution === "deferred") return [];
  const { dispatch } = choice;
  if (!dispatch) return movesOut(choice.label) ? [`${label}说了要另开任务，却没写 dispatch（title、body）：用户选了它就要能直接派出去；不是要另开就换个说法`] : [];
  return [
    ...(!dispatch.title ? [`${label}的 dispatch 缺 title`] : dispatch.title.length > ADVICE_DISPATCH_TITLE_LIMIT
      ? [`${label}的 dispatch.title 有 ${dispatch.title.length} 字，最多 ${ADVICE_DISPATCH_TITLE_LIMIT} 字`] : []),
    ...(!dispatch.body ? [`${label}的 dispatch 缺 body：接手的看不到这场对话，写清目标、现状、怎么算做完`] : []),
  ];
}

/** `dispute`：选项对应哪一档裁定只在看驳回时有意义，别的场合顾问顺手填了就丢掉。 */
function questionOf(raw: unknown, dispute: boolean): AdviceQuestion | null {
  const value = structured(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const choices = structured(input.choices);
  return {
    summary: textOf(input.summary, 400),
    choices: (Array.isArray(choices) ? choices : []).map((item): AdviceChoice => {
      const choice = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const resolution = dispute ? RESOLUTIONS.find((option) => option === choice.resolution) : undefined;
      const dispatch = resolution === "deferred" ? undefined : dispatchOf(choice.dispatch);
      return {
        label: textOf(choice.label, 400).replace(/\s+/g, " "), sees: textOf(choice.sees, 400).replace(/\s+/g, " "),
        loses: textOf(choice.loses, 400).replace(/\s+/g, " "),
        ...(choice.stop === true ? { stop: true } : {}), ...(resolution ? { resolution } : {}),
        ...(dispatch ? { dispatch } : {}),
      };
    }),
    recommended: Number(input.recommended),
    recommendReason: textOf(input.recommendReason, 400),
  };
}

export type SubmittedAdvice = { conclusion: ReviewAdviceConclusion; submission: ReviewAdviceSubmission; question: AdviceQuestion | null };

/** `dispute` = 这次看的是执行者的驳回；`canDefer` = 执行者提了「转独立任务」，选项才能用那一档。 */
export function submittedAdviceOf(raw: Record<string, unknown>, context: { dispute: boolean; canDefer: boolean }): SubmittedAdvice {
  const problems: string[] = [];
  const conclusion = REVIEW_ADVICE_CONCLUSIONS.find((item) => item === raw.conclusion);
  if (!conclusion) problems.push(`conclusion 只能是 ${REVIEW_ADVICE_CONCLUSIONS.join(" / ")}`);
  if (conclusion === "unfounded" && !context.dispute) problems.push("unfounded 只在看执行者驳回时能用");
  const need = textOf(raw.need);
  const unrequested = textOf(raw.unrequested);
  const dissolve = textOf(raw.dissolve);
  if (!need) problems.push("need 必填：用户真正想得到什么");
  if (!unrequested) problems.push("unrequested 必填：现在的做法是不是在追一个用户没要求的保证");
  if (!dissolve) problems.push("dissolve 必填：需求稍微改一下，这类问题能不能整个消失");
  const basis = textOf(raw.basis);
  const next = textOf(raw.next);
  if (!basis) problems.push("basis 必填：结论的依据，指得到材料里的哪一处");
  if (!next) problems.push("next 必填：下一步怎么做");
  const sites = listOf(raw.sites);
  if (conclusion === "incomplete" && !sites.length) problems.push("结论是没修全时 sites 必填：列出全部同类位置");
  const alternative = textOf(raw.alternative) || null;
  if (conclusion === "wrong_approach" && !alternative) problems.push("结论是做法不对时 alternative 必填：换成什么做法");
  const impacts = structured(raw.userImpact);
  const given = Array.isArray(impacts) ? impacts : [];
  if (!Array.isArray(impacts)) problems.push("userImpact 必填：用户用起来有没有区别，没有就给空数组");
  const userImpact = REVIEW_ADVICE_IMPACTS.filter((item) => given.includes(item)) as ReviewAdviceImpact[];
  if (given.some((item) => !(REVIEW_ADVICE_IMPACTS as readonly unknown[]).includes(item))) {
    problems.push(`userImpact 只能是 ${REVIEW_ADVICE_IMPACTS.join(" / ")}，没有区别就给空数组`);
  }
  let question: AdviceQuestion | null = null;
  let badQuestion = false;
  if (conclusion && adviceDecider({ conclusion, userImpact }) === "user") {
    question = questionOf(raw.question, context.dispute);
    const found = question ? checkAdviceQuestion(question)
      : ["这件事要由用户定（需求该调整、超出范围，或者 userImpact 不为空），question 必填"];
    question?.choices.forEach((choice, index) => found.push(...dispatchProblems(choice, `第 ${index + 1} 个选项`)));
    if (question && context.dispute) {
      question.choices.forEach((choice, index) => {
        if (!choice.resolution) found.push(`第 ${index + 1} 个选项缺 resolution：选它等于哪一档裁定`);
        else if (choice.resolution === "deferred" && !context.canDefer) {
          found.push(`第 ${index + 1} 个选项用了 deferred：执行者没有提出哪几条该转独立任务，用不了这一档`);
        }
      });
    }
    badQuestion = found.length > 0;
    problems.push(...found);
  }
  if (problems.length) {
    throw new AdviceRejection(problems, badQuestion ? choiceQuestionRejection(problems)
      : `这份判断还缺东西，改完再交：\n${problems.map((item) => `- ${item}`).join("\n")}`);
  }
  const summary = plainSummaryOf(raw.summary, "summary", "用户靠这一句知道顾问的判断是什么");
  return { conclusion: conclusion!, question, submission: { need, unrequested, dissolve, basis, next, sites, alternative, userImpact, summary } };
}

export type StanceInput = { adviceId: string; kind: ReviewAdviceStanceKind; summary: string; reason: string | null; plan: string | null };

export function stanceOf(raw: Record<string, unknown>): StanceInput {
  const kind = REVIEW_ADVICE_STANCES.find((item) => item === raw.stance);
  if (!kind) throw new Error(`stance 只能是 ${REVIEW_ADVICE_STANCES.join(" / ")}`);
  const adviceId = textOf(raw.adviceId);
  if (!adviceId) throw new Error("adviceId 必填：写交接里标着的那一个，说清是在对哪一次判断表态");
  const reason = textOf(raw.reason) || null;
  const plan = textOf(raw.plan) || null;
  if (kind !== "adopt" && !reason) throw new Error("部分采纳或拒绝要写 reason：具体依据是什么，指到代码或可复现的步骤");
  if (kind !== "adopt" && !plan) throw new Error("部分采纳或拒绝要写 plan：那你打算怎么改");
  return { adviceId, kind, reason, plan, summary: plainSummaryOf(raw.summary, "summary", "用户靠这一句知道你怎么看顾问的判断") };
}
