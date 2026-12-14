// 新增一条之前，在已有记忆里找意思相近的（docs/bots.md §3「Navi 先在已有记忆里找意思相近的」）。两路合起来：
//  · 词面（memory-rules.ts `similarMemories`）：同一件事换个语序、少几个字，当场就能认出来，不花模型；
//  · 近义（这里）：「偏好中文回复」和「所有答复请用汉语」一个字都不重合，词面认不出来 —— 拿整本记忆和新的那句
//    问一次 Bot 自己的执行器（一次性、不带工具，memory-model.ts），让它点出说的是同一件事、会冲突、该合成一条的。
// 两路的结果并起来退回给 Bot。近义那一路跑不成（执行器挂了、超时、答非所问）就只用词面那一路，并在日志里留一句：
// 记不进去比多一条重复更伤人。
//
// 同一句话、同一本记忆只问一次：Bot 被退回、声明无关之后带着同一句话再来时，用上次的结论（否则两次回答不一样，
// 它就得一直声明下去）。
import { createHash } from "node:crypto";
import type { BotRow } from "./registry.js";
import { jsonObjectIn, runMemoryModel } from "./memory-model.js";
import { similarMemories } from "./memory-rules.js";
import type { MemoryRow } from "./memory-store.js";

const NEAR_MAX = 3;
const CACHE_MAX = 200;
const asked = new Map<string, number[]>();

/** 跟 `text` 意思相近的在用记忆：词面命中的在前，近义补上的在后。 */
export async function similarForAdd(bot: BotRow, text: string, active: MemoryRow[]): Promise<MemoryRow[]> {
  if (!active.length) return [];
  const lexical = similarMemories(text, active).map((hit) => hit.memory);
  const byNo = new Map(active.map((row) => [row.no, row] as const));
  const semantic = (await semanticNos(bot, text, active)).flatMap((no) => byNo.get(no) ?? []);
  return [...new Map([...lexical, ...semantic].map((row) => [row.id, row] as const)).values()];
}

async function semanticNos(bot: BotRow, text: string, active: MemoryRow[]): Promise<number[]> {
  const book = [...active].sort((a, b) => a.no - b.no);
  const key = createHash("sha256").update(JSON.stringify([bot.id, text, book.map((row) => [row.no, row.text])])).digest("hex");
  const cached = asked.get(key);
  if (cached) return cached;
  let said: string;
  try {
    said = await runMemoryModel(similarPrompt(text, book), bot, "similar");
  } catch (error) {
    console.warn(`[bot-memory] 近义核对没跑成，这次只按词面：${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
  const raw = jsonObjectIn(said)?.nos;
  if (!Array.isArray(raw)) {
    console.warn("[bot-memory] 近义核对没给 {\"nos\": [...]}，这次只按词面");
    return [];
  }
  const known = new Set(book.map((row) => row.no));
  const nos = [...new Set(raw.filter((no): no is number => Number.isInteger(no) && known.has(no as number)))].slice(0, NEAR_MAX);
  if (asked.size >= CACHE_MAX) asked.delete(asked.keys().next().value!);
  asked.set(key, nos);
  return nos;
}

export function similarPrompt(text: string, book: MemoryRow[]): string {
  return [
    "Navi 要往一个 Bot 的记忆本里新记一句话。找出本子里跟它说的是同一件事、意思重叠、会互相矛盾、或者应该合成一条的那几条",
    "（换了说法、换了语言也算）。只是话题相关、说的是不同的事，不算。宁缺勿滥。",
    "",
    `新的一句：${text}`,
    "",
    "记忆本（#编号 内容）：",
    ...book.map((row) => `#${row.no} ${row.text}`),
    "",
    `只输出一个 JSON 对象 {"nos":[编号...]}，最多 ${NEAR_MAX} 个，没有就给空列表，不要任何别的文字。`,
  ].join("\n");
}
