// 新增一条之前，在已有记忆里找意思相近的（docs/bots.md §3「Navi 先在已有记忆里找意思相近的」）。两路合起来：
//  · 词面（memory-rules.ts `similarMemories`）：同一件事换个语序、少几个字，当场就能认出来，不花模型；
//  · 近义（这里）：「偏好中文回复」和「所有答复请用汉语」一个字都不重合，词面认不出来 —— 拿整本记忆和新的那句
//    问一次 Bot 自己的执行器（一次性、不带工具，memory-model.ts），让它点出说的是同一件事、会冲突、该合成一条的。
// 两路的结果并起来退回给 Bot。近义那一路跑不成（执行器挂了、超时、答非所问）就是「没查过」，不是「没有相近的」：
// 这次不记，告诉 Bot 原因、让它过一会儿再记 —— 只靠词面放行，换个说法的同一件事就又记了一遍。
//
// 同一句话、同一本记忆只问一次：Bot 被退回、声明无关之后带着同一句话再来时，用上次的结论（否则两次回答不一样，
// 它就得一直声明下去）。
import { createHash } from "node:crypto";
import type { BotRow } from "./registry.js";
import { jsonObjectIn, runMemoryModel } from "./memory-model.js";
import { similarMemories } from "./memory-rules.js";
import { BotMemoryError, type MemoryRow } from "./memory-store.js";

const NEAR_MAX = 3;
const CACHE_MAX = 200;
const asked = new Map<string, number[]>();

/** 跟 `text` 意思相近的在用记忆：词面命中的在前，近义补上的在后。近义核对没跑成就抛（503）。 */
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
    throw unchecked(error instanceof Error ? error.message : String(error));
  }
  const raw = jsonObjectIn(said)?.nos;
  if (!Array.isArray(raw)) throw unchecked("模型没有按要求只给一个 {\"nos\": [...]}");
  const known = new Set(book.map((row) => row.no));
  const nos = [...new Set(raw.filter((no): no is number => Number.isInteger(no) && known.has(no as number)))].slice(0, NEAR_MAX);
  if (asked.size >= CACHE_MAX) asked.delete(asked.keys().next().value!);
  asked.set(key, nos);
  return nos;
}

function unchecked(why: string): BotMemoryError {
  console.warn(`[bot-memory] 近义核对没跑成：${why}`);
  return new BotMemoryError(`没记下：这次没能核对本子里有没有意思相近的（${why}）。过一会儿再 add 一次。`, 503);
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
