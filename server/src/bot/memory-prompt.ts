// Bot 的记忆怎么进上下文（docs/bots.md §2「人设 → 记忆 → 压缩摘要 → 最近原话」、§3）。
//
// 整本是常驻层的一段（bot/context-view.ts `botStanding`，插口 bot/memory-slot.ts）：条数上限 40、每条 60 字，整本最多
// 两千来字。新起的上下文整份带；续上的会话里它一变（用户在面板里改的、整理合并的、撤销回来的），新版就附在下一轮前面
// （bot/turn.ts 按指纹比），所以 Bot 手里的永远是现在这一版，不靠它记得会话里哪一份最新。
// 怎么用记忆的规矩（MEMORY_RULES）也在常驻层里，跟「能做什么」放在一起。
import { BOT_MEMORY_LIMIT, BOT_MEMORY_TEXT_MAX } from "@navi/shared/bot-memory";
import { bookSnapshot } from "./memory-store.js";

export const MEMORY_RULES = [
  `- 记忆：你有一本跨对话保留的记忆（下面【记忆】那一段），只能用 navi 的 remember 工具增、改、删。一条只写一句话、不超过 ${BOT_MEMORY_TEXT_MAX} 字，最多 ${BOT_MEMORY_LIMIT} 条。`,
  "  - 只记长期有用的：用户的偏好、约定、项目里的固定事实。用户让你记、或你发现以后还会用到时再记。",
  "  - 不记工作状态：进度、提交号、任务 id、这一次的临时要求、没确认的猜测 —— 那些在任务和账本里，记进来很快就过时。",
  "  - 新增时如果已有意思相近的，Navi 会把那几条退回来：同一件事就 edit 改写其中一条，另一件事就带上 unrelatedTo 再记。",
  "  - 用户说「忘了这个」「这个不对」，就 delete 或 edit 对应那条。",
  "  - 你看到之后被用户或整理改过的那条，edit / delete 会被退回并给出它现在的样子：看过之后还要改 / 删，就带上 was（它现在那句话）再调一次。",
].join("\n");

/** 整本记忆渲染成常驻层里【记忆】下面那一段（按编号排），连同这是本子的哪一版（同一笔读出来）。 */
export async function memoryText(botId: string): Promise<{ text: string; revision: number }> {
  const snapshot = await bookSnapshot(botId);
  const rows = [...snapshot.rows].sort((a, b) => a.no - b.no);
  const head = `${rows.length}/${BOT_MEMORY_LIMIT} 条（整本；增、改、删用 remember 工具，按 #编号指代）`;
  const body = rows.length ? rows.map((row) => `#${row.no} ${row.text}`).join("\n") : "（还没有）";
  return { text: `${head}\n${body}`, revision: snapshot.revision };
}
