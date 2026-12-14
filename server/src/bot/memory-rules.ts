// 记忆的两道内容闸（docs/bots.md §3）：像不像工作状态、跟已有的哪几条意思相近。只做纯判断，不碰库。
//
// **工作状态不进记忆**：进度、提交号、任务 id、这一次的临时安排由任务和账本承担，写进记忆就是一条
// 很快过期、却每轮都占上下文的话。提示词里讲过一遍（bot/turn.ts），这里在工具上再拦一道 —— 只拦
// 「几乎不会是长期事实」的那些写法，拿不准的放过：误拦一句真偏好比漏一句进度更伤人。
// 用户自己手动写的不过这道闸（用户说了算）。
//
// **意思相近**：没有向量库，也不为一句 60 字的话去调模型。按词面重合算 —— 英文 / 数字按词、中文按相邻
// 两字切开，每个片段按它在这本记忆里有多常见降权（「用户」「项目」这种几乎每条都有的词不该让两条
// 毫不相干的话撞上），再按较短那句算加权的重合比例。阈值偏松：误报的代价是 Bot 多说一句「与它无关」，漏报的
// 代价是本子里多一条重复。
import { normalizeMemoryText } from "@navi/shared/bot-memory";

const WORK_STATE: readonly [RegExp, string][] = [
  [/(?<![0-9a-z])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![0-9a-z])/i, "提交号"],
  [/(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{12}(?![A-Za-z0-9_-])/, "任务 id"],
  [/\bnavi\/[A-Za-z0-9_-]+/, "任务分支"],
  [/进度|进展到|进行中|正在(?:做|改|跑|修|写|查|处理|等)|做到一半|还没做完|已提交|已合并|已推送|待验收|第\s*\d+\s*轮/, "进度"],
  [/刚才|刚刚|今天|昨天|明天|今晚|这周|本周|下周|这次|这一轮/, "这一次的临时安排"],
  [/\b(?:TODO|WIP)\b/i, "待办"],
];

/** 像工作状态就给出是哪一类，不像给 null。 */
export function workStateKind(text: string): string | null {
  for (const [pattern, kind] of WORK_STATE) if (pattern.test(text)) return kind;
  return null;
}

export const WORK_STATE_REFUSAL = (kind: string) =>
  `这句像工作状态（${kind}）：进度、提交号、任务 id、这一次的临时安排不进记忆，它们在任务和账本里。只记长期有用的偏好、约定、项目里的固定事实。`;

/**
 * 可能是 Navi id 的片段（12 位、大小写混排）。上面的规则只拦带数字的；不带数字的交给调用方查库确认
 * （bot/memory-store.ts），免得把 `JavaScriptTS` 这种词当成 id。
 */
export function idLikeTokens(text: string): string[] {
  return (text.match(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{12}(?![A-Za-z0-9_-])/g) ?? [])
    .filter((token) => /[a-z]/.test(token) && /[A-Z]/.test(token));
}

const CJK = /[㐀-鿿豈-﫿]/;

/** 切片：英文 / 数字按词，中文按相邻两字（单独一个字的就用这个字）。 */
export function memoryTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const lowered = normalizeMemoryText(text).toLowerCase();
  for (const word of lowered.match(/[a-z0-9][a-z0-9_.+#-]*/g) ?? []) if (word.length > 1) tokens.add(word);
  let run = "";
  const flush = () => {
    const chars = [...run];
    if (chars.length === 1) tokens.add(chars[0]!);
    for (let i = 0; i + 1 < chars.length; i += 1) tokens.add(chars[i]! + chars[i + 1]!);
    run = "";
  };
  for (const char of lowered) {
    if (CJK.test(char)) run += char;
    else flush();
  }
  flush();
  return tokens;
}

/** 到这个分数就算意思相近、要 Bot 表态。 */
export const SIMILAR_AT = 0.3;
const SIMILAR_TOP = 3;

/** 已有记忆里跟 `text` 意思相近的，按相近程度排，最多三条。 */
export function similarMemories<T extends { text: string }>(text: string, book: readonly T[]): { memory: T; score: number }[] {
  const candidate = memoryTokens(text);
  const docs = book.map((memory) => ({ memory, tokens: memoryTokens(memory.text) }));
  const df = new Map<string, number>();
  for (const tokens of [candidate, ...docs.map((doc) => doc.tokens)]) {
    for (const token of tokens) df.set(token, (df.get(token) ?? 0) + 1);
  }
  const total = docs.length + 1;
  const weight = (token: string) => Math.log(1 + total / (df.get(token) ?? 1));
  const mass = (tokens: Set<string>) => [...tokens].reduce((sum, token) => sum + weight(token), 0);
  const candidateMass = mass(candidate);
  return docs
    .map(({ memory, tokens }) => {
      const shared = [...tokens].filter((token) => candidate.has(token)).reduce((sum, token) => sum + weight(token), 0);
      // 按短的那句算重合比例：一句短话整个落在一条长记忆里，就是在说同一件事。
      const denominator = Math.min(candidateMass, mass(tokens));
      return { memory, score: denominator ? shared / denominator : 0 };
    })
    .filter((hit) => hit.score >= SIMILAR_AT)
    .sort((a, b) => b.score - a.score)
    .slice(0, SIMILAR_TOP);
}
