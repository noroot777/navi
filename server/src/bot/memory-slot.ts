// Bot 记忆在上下文里的位置（docs/bots.md §3）。上下文管理按这两个插口走：
//
//  · `botMemoryBlock`：整本记忆（bot/memory-prompt.ts），排在人设之后、压缩摘要之前，每次新起上下文都带；续上旧会话时
//    它要是变了，新版附在这一轮消息前面（bot/context-turn.ts 按指纹比）。
//  · `flushBotMemory`：压缩之前让 Bot 静默过一遍、把值得长期记的写进记忆。还没接上，恒 `skipped`，
//    压缩照常进行（bot/context-compact.ts）。
//
// 接上 flush 时只改它的实现：调用方、顺序、失败口径（静默那一轮失败不拦压缩）都不用动。
import { memoryText } from "./memory-prompt.js";
import type { BotRow } from "./registry.js";

/** 整本记忆，渲染成上下文里的一段。 */
export async function botMemoryBlock(bot: BotRow): Promise<string> {
  return (await memoryText(bot.id)).text;
}

/** 压缩前的静默记忆整理。`skipped` = 记忆工具还没有，这一步跳过。 */
export async function flushBotMemory(_bot: BotRow, _signal: AbortSignal): Promise<"done" | "skipped"> {
  return "skipped";
}
