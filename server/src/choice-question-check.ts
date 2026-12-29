// 熔断路径上那道选择题的**硬格式**校验（工具侧，不靠提示词）。
//
// 用户只在「方案该怎么定」时被找，而他对现在收到的驳回/裁定摘要的评价是「每次都看不懂」——
// 那几段字写给的是审查者，满篇文件名、函数名、轮次。熔断把执行者卡在「要么改全、要么问用户」，
// 问的那一下就必须是人话，所以这里按关键词做机械判定：违规就退回、逐条说改什么；合规的一个字
// 都不多花（错误信息只在违规时出现）。
//
// 只做「按关键词判」，**不做语义判**：后果句认的是「会 / 失去 / 代价 …」这类词，不判断那句话
// 说得对不对。判据宁严勿松的方向是对的：被退回只多一次改写，放过一道看不懂的题则是用户要为它
// 回头读一遍代码。
//
// 写成纯函数、不认识任务和熔断状态：要不要对非熔断的 ask_question 也开，是调用点的事。

import { ADVICE_CHOICE_LIMITS, ADVICE_CHOICES_MAX, ADVICE_CHOICES_MIN, type AdviceQuestion } from "@navi/shared/review-advice";

export type ChoiceQuestion = {
  /** 背景（多问题时是共同引言）。 */
  question: string;
  options: string[];
  items?: Array<{ question: string; options?: string[] }> | null;
};

const MIN_OPTIONS = 2;
const MAX_OPTIONS = 4;
const MAX_SENTENCES = 2;

/** 用户界面上常见、长得像驼峰的产品名：不算代码标识符。 */
const PRODUCT_WORDS = new Set([
  "macOS", "iOS", "iPadOS", "iPhone", "iPad", "GitHub", "GitLab", "JavaScript", "TypeScript",
  "PowerShell", "WeChat", "YouTube", "ChatGPT", "OpenAI", "DeepSeek", "LinkedIn", "PayPal",
]);

/** 路径里一段的字符：任何文字（中文目录名照样是目录名）+ 数字 + 常见的文件名符号。 */
const SEGMENT = String.raw`[\p{L}\p{N}_.@-]+`;
const EXTENSIONS = "tsx?|jsx?|mjs|cjs|json|md|py|go|rs|java|kt|swift|css|scss|html|sh|ya?ml|toml|sql|lock";

/** 认路径的几种写法（说明见 FORBIDDEN 里「文件路径」那一项）。 */
const PATH_SHAPES: Array<{ pattern: RegExp; accept?: (hit: string) => boolean }> = [
  { pattern: new RegExp(String.raw`(?<![A-Za-z0-9_.~])(?:~|\.{1,2})\/${SEGMENT}(?:\/${SEGMENT})*`, "gu") },
  { pattern: new RegExp(String.raw`(?<![A-Za-z0-9_.~\/])\/${SEGMENT}(?:\/${SEGMENT})+`, "gu") },
  { pattern: new RegExp(String.raw`(?<![\p{L}\p{N}_.~\/])\/${SEGMENT}`, "gu") },
  {
    pattern: new RegExp(String.raw`(?<![\p{L}\p{N}_.@-])${SEGMENT}(?:\/${SEGMENT})+`, "gu"),
    accept: (hit) => /[A-Za-z0-9]{2,}/.test(hit) && /[^\x00-\x7f]/.test(hit),
  },
  { pattern: /[A-Za-z]:\\[^\s]+/g },
  { pattern: new RegExp(String.raw`(?<![\p{L}\p{N}_-])[\p{L}\p{N}_-]+\.(?:${EXTENSIONS})(?![\p{L}\p{N}_])`, "gu") },
];

/** 每一类禁入字眼：名字（写进退回说明）+ 怎么认。判词边界一律用「前后不是字/数字」，不用 `\b`（见下）。 */
const FORBIDDEN: Array<{ what: string; find: (text: string) => string | null }> = [
  {
    // 按**路径语法本身**认，不看它前面挨着什么字、也不要求每段多长（第 2 轮审查 F3：`请修改/用户/配置`
    // 紧贴中文、`src/配` 是单字目录，上一版都放过了）：
    //   · `~/`、`./`、`../` 起头：明确的路径写法，前面是什么都算；
    //   · `/` 起头且至少两段（`/用户/配置`）：同上；只有一段的（`/用户`）要求前面不是字，
    //     否则 `启用/禁用` 这种口语里的「或」就成了路径；
    //   · 不带前缀、但有一段含两个以上连续字母数字、又混着中文的（`src/配`）；
    //   · Windows 盘符；带扩展名的文件名（`配置.json`）。
    // 纯字母数字的 `x/y` 归下面的「路径或分支名」。代价是三段以上的口语（`开/关/自动`）也会被当成
    // 路径退回 —— 方向是对的：多改写一次，好过放过一道看不懂的题。
    what: "文件路径",
    find: (text) => PATH_SHAPES.map((shape) => [...text.matchAll(shape.pattern)].map((match) => match[0])
      .find((hit) => shape.accept?.(hit) ?? true)).find(Boolean) ?? null,
  },
  {
    // `navi/xxx`、`origin/main`、`src/main.ts`：纯字母数字的 `x/y` 分不清是分支还是目录，一起报。
    // 两边都至少两个字符，`A/B` 这种口语不算。
    what: "路径或分支名",
    find: (text) => [...text.matchAll(/(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{2,}\/[A-Za-z0-9_./-]{2,}/g)]
      .map((match) => match[0]).find((hit) => /[A-Za-z]/.test(hit)) ?? null, // `50/50` 是比例，不是路径
  },
  {
    // 驼峰、帕斯卡、蛇形，以及前导下划线的（`_repair_mode`、`_private`、`__init__`）。边界不能用
    // `\b`：下划线本身算词字符，`_repair_mode` 的 `_` 和 `r` 之间没有词边界，从中间起匹配不上。
    what: "代码标识符",
    find: (text) => {
      const identifier = /(?<![A-Za-z0-9_])(?:_*[a-z]+[A-Z][A-Za-z0-9]*|_*[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|_*[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]*|_+[A-Za-z][A-Za-z0-9]*)(?![A-Za-z0-9_])/g;
      for (const match of text.matchAll(identifier)) {
        if (!PRODUCT_WORDS.has(match[0])) return match[0];
      }
      return null;
    },
  },
  {
    // 7–40 位十六进制，且字母数字都有（纯数字是数量，纯字母是单词）。
    what: "commit",
    find: (text) => {
      for (const match of text.matchAll(/(?<![A-Za-z0-9_])[0-9a-f]{7,40}(?![A-Za-z0-9_])/gi)) {
        if (/\d/.test(match[0]) && /[a-f]/i.test(match[0])) return match[0];
      }
      return null;
    },
  },
  {
    what: "「第 N 轮」",
    find: (text) => /第\s*[\d一二三四五六七八九十两]+\s*轮/.exec(text)?.[0] ?? null,
  },
];

/** 「选它你会… / 会失去…」一类后果句：按关键词认。 */
const CONSEQUENCE = /会|将|导致|代价|失去|换来|意味着|后果|好处|坏处|风险|损失|得到|省下|多花|少了|就能|就得/;

/** 句子数：按句末标点与换行切，空段不算。 */
export function sentenceCount(text: string): number {
  return text.split(/[。！？!?]+|\n+|\.(?=\s|$)/).map((part) => part.trim()).filter(Boolean).length;
}

/**
 * 不算好处的「好处」：审查不再挑、判法更严谨这一类。那是审查者和执行者的事，用户用起来没有任何区别 ——
 * 真发生过的一道题（v9Ps5S1vbnKt）格式全对，给推荐项写的好处是「不再被审查挑出漏洞」，代价却是用户要的
 * 成品被折起来，用户看不出那是在拿自己的东西去换审查通过。
 */
const NOT_A_BENEFIT = [
  /审查.{0,10}(?:挑|漏洞|毛病|打回|通过|放过|找茬|报|提意见|追问)/,
  /(?:通过|过得?了|应付|满足|不被|不再被|免得被?).{0,4}审查/,
  /(?:判法|判定|判据|判断逻辑|口径|逻辑|实现|代码|架构|结构|证明|方案本身).{0,6}(?:更|变得)?(?:严谨|严密|严格|完备|完整|干净|整洁|优雅|一致|统一|自洽|清晰)/,
];

function notABenefitIn(text: string): string | null {
  for (const pattern of NOT_A_BENEFIT) {
    const hit = pattern.exec(text);
    if (hit) return hit[0];
  }
  return null;
}

const NOT_A_BENEFIT_FIX = "用户用起来感觉不到，不算好处也不算代价；写他会看到或失去的东西";

function forbiddenIn(text: string): string[] {
  const hits = FORBIDDEN.flatMap(({ what, find }) => {
    const hit = find(text);
    return hit ? [{ what, hit }] : [];
  });
  // 同一串被两类各认一次（`src/main.ts` 既是分支名的形状又含文件名）只报更长的那一处。
  return hits.filter(({ hit }, index) => !hits.some((other, at) => at !== index
    && other.hit.includes(hit) && (other.hit !== hit || at < index)))
    .map(({ what, hit }) => `${what}「${hit}」`);
}

/**
 * 校验一道选择题。返回**要改的地方**，一条一行；空数组 = 合规。
 *
 * 多问题（`items`）时每个子问题各自是一道选择题，顶层 `question` 当共同背景核。
 */
export function checkChoiceQuestion(input: ChoiceQuestion): string[] {
  const problems: string[] = [];
  const background = (label: string, text: string) => {
    if (sentenceCount(text) > MAX_SENTENCES) {
      problems.push(`${label}有 ${sentenceCount(text)} 句，最多 ${MAX_SENTENCES} 句：只留「要定什么、为什么现在要定」`);
    }
    const hits = forbiddenIn(text);
    if (hits.length) problems.push(`${label}里有${hits.join("、")}：换成用户看得懂的说法`);
  };
  const options = (label: string, list: string[]) => {
    if (list.length < MIN_OPTIONS || list.length > MAX_OPTIONS) {
      problems.push(`${label}有 ${list.length} 个选项，要 ${MIN_OPTIONS}–${MAX_OPTIONS} 个`);
    }
    list.forEach((option, index) => {
      const hits = forbiddenIn(option);
      if (hits.length) problems.push(`${label}第 ${index + 1} 个里有${hits.join("、")}：换成用户看得懂的说法`);
      if (!CONSEQUENCE.test(option)) {
        problems.push(`${label}第 ${index + 1} 个没有后果句：补一句「选它你会…／会失去…」`);
      }
      const hollow = notABenefitIn(option);
      if (hollow) problems.push(`${label}第 ${index + 1} 个写了「${hollow}」：${NOT_A_BENEFIT_FIX}`);
    });
  };
  background("背景", input.question);
  if (input.items?.length) {
    input.items.forEach((item, index) => {
      background(`第 ${index + 1} 个问题`, item.question);
      options(`第 ${index + 1} 个问题的选项`, item.options ?? []);
    });
  } else {
    options("选项", input.options);
  }
  return problems;
}

/** 这句话能不能原样摆给用户：没有代码里的名字、路径这些。 */
export const readsPlain = (text: string): boolean => forbiddenIn(text).length === 0;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
/** 比两个选项一不一样时去掉标点和空白：只换个标点不算差别。 */
const bare = (text: string) => text.replace(/[\s\p{P}]+/gu, "");

/**
 * 校验一道**结构化**的选择题（顾问写给用户的那种，@navi/shared/review-advice 的 `AdviceQuestion`），返回要改
 * 的地方，空数组 = 合规。每个选项分开写「你会看到什么变化」「你会失去什么」，所以比上面那道自由文本的多核
 * 两件事：选项之间有没有用户感觉得到的差别，推荐的是哪一个、为什么。
 */
export function checkAdviceQuestion(question: AdviceQuestion): string[] {
  const problems: string[] = [];
  const plain = (label: string, text: string, hollowToo = true) => {
    const hits = forbiddenIn(text);
    if (hits.length) problems.push(`${label}里有${hits.join("、")}：换成用户看得懂的说法`);
    const hollow = hollowToo ? notABenefitIn(text) : null;
    if (hollow) problems.push(`${label}写了「${hollow}」：${NOT_A_BENEFIT_FIX}`);
  };
  const { choices, recommended } = question;
  if (!oneLine(question.summary)) problems.push("缺一句「要定的是什么」");
  else if (sentenceCount(question.summary) > MAX_SENTENCES) {
    problems.push(`要定的是什么写了 ${sentenceCount(question.summary)} 句，最多 ${MAX_SENTENCES} 句`);
  }
  plain("要定的是什么", question.summary, false);
  if (choices.length < ADVICE_CHOICES_MIN || choices.length > ADVICE_CHOICES_MAX) {
    problems.push(`有 ${choices.length} 个选项，要 ${ADVICE_CHOICES_MIN}–${ADVICE_CHOICES_MAX} 个`);
  }
  choices.forEach((choice, index) => {
    const label = `第 ${index + 1} 个选项`;
    for (const [field, what] of [["label", "选什么"], ["sees", "你会看到什么变化"], ["loses", "你会失去什么"]] as const) {
      const text = oneLine(choice[field]);
      if (!text) problems.push(`${label}缺「${what}」`);
      else if (text.length > ADVICE_CHOICE_LIMITS[field]) {
        problems.push(`${label}的「${what}」有 ${text.length} 字，最多 ${ADVICE_CHOICE_LIMITS[field]} 字`);
      }
      plain(`${label}的「${what}」`, choice[field], field !== "label");
    }
  });
  choices.forEach((choice, index) => {
    const twin = choices.findIndex((other) => bare(other.sees) === bare(choice.sees) && bare(other.loses) === bare(choice.loses));
    if (twin < index) problems.push(`第 ${twin + 1} 个和第 ${index + 1} 个选项看到的、失去的都一样：用户感觉不到差别，合成一个或者自己定`);
  });
  if (choices.length > 1 && new Set(choices.map((choice) => bare(choice.sees))).size === 1) {
    problems.push("每个选项看到的变化都一样：选哪个用起来没区别的事不用问用户，自己定");
  }
  if (!Number.isInteger(recommended) || recommended < 1 || recommended > choices.length) {
    problems.push(`推荐项要是 1–${choices.length} 里的一个`);
  }
  if (!oneLine(question.recommendReason)) problems.push("缺一句推荐理由");
  plain("推荐理由", question.recommendReason);
  return [...new Set(problems)];
}

/** 退回时的那段说明：先说为什么被退，再逐条说改什么。 */
export function choiceQuestionRejection(problems: string[]): string {
  return "这道题要交给用户拍板，必须是没读过代码的人也看得懂的选择题，下面几处改完再提：\n" +
    problems.map((problem) => `- ${problem}`).join("\n");
}
