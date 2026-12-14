// Bot 记忆在上下文里的位置（docs/bots.md §3）。记忆本身由另一条任务做，这里只留好两个插口，上下文管理按它们走：
//
//  · `botMemoryBlock`：整本记忆，排在人设之后、压缩摘要之前，每次新起上下文都带；续上旧会话时它要是变了，
//    新版附在这一轮消息前面（bot/context-turn.ts 按指纹比）。现在恒为空串，上下文里就没有这一层。
//  · `flushBotMemory`：压缩之前让 Bot 静默过一遍、把值得长期记的写进记忆。记忆工具没就绪时恒 `skipped`，
//    压缩照常进行（bot/context-compact.ts）。
//
// 记忆那条任务落地时只改这两个函数的实现：调用方、顺序、失败口径（静默那一轮失败不拦压缩）都不用动。
import type { BotRow } from "./registry.js";

/** 整本记忆，渲染成上下文里的一段；没有记忆就是空串。 */
export async function botMemoryBlock(_bot: BotRow): Promise<string> {
  return "";
}

/** 压缩前的静默记忆整理。`skipped` = 记忆工具还没有，这一步跳过。 */
export async function flushBotMemory(_bot: BotRow, _signal: AbortSignal): Promise<"done" | "skipped"> {
  return "skipped";
}
