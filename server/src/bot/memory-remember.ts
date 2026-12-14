// Bot 的「记住」工具在服务端的那一半（docs/bots.md §3）：新增 / 改写 / 删除，三件事一个入口。
//
// 新增要过三道：字数和单句（超长直接拒收）、工作状态（memory-rules.ts）、意思相近 —— Navi 先在已有记忆里
// 找意思相近的（词面 + 近义两路，memory-similar.ts），找到就把那几条退回去，要 Bot 要么改写其中一条把新内容并进去，要么在 `unrelatedTo` 里
// 逐条声明与它们无关，之后才允许新增。满了直接拒，提示先合并或删除。
// 每次改动都记下引起它的那句对话（memory-source.ts），回复下面那行「记住了 N 条」按它算。
import { BOT_MEMORY_LIMIT, type BotMemoryChangeView } from "@navi/shared/bot-memory";
import type { BotRow } from "./registry.js";
import { currentTurnSource } from "./memory-source.js";
import { similarForAdd } from "./memory-similar.js";
import { activeMemories, BotMemoryError, checkedMemoryText, commit, MEMORY_FULL, type MemoryRow } from "./memory-store.js";
import { maybeTidyMemory } from "./memory-tidy.js";

export interface RememberResult {
  change: BotMemoryChangeView;
  /** 给 Bot 看的一句话。 */
  message: string;
  count: number;
  limit: number;
}

const noOf = (value: unknown): number => {
  if (!Number.isInteger(value) || (value as number) <= 0) throw new BotMemoryError("no 要是记忆的编号（#后面那个数）");
  return value as number;
};

const liveByNo = (rows: MemoryRow[], no: number): MemoryRow => {
  const row = rows.find((candidate) => candidate.no === no);
  if (!row || row.status !== "active") throw new BotMemoryError(`#${no} 不在记忆里（可能已经删了）`, 404);
  return row;
};

const quoted = (rows: { no: number; text: string }[]) => rows.map((row) => `#${row.no}「${row.text}」`).join("、");

function refuseSameOrFull(active: MemoryRow[], text: string): void {
  const same = active.find((row) => row.text === text);
  if (same) throw new BotMemoryError(`已经记着这一句了（#${same.no}），不用再记。`, 409);
  if (active.length >= BOT_MEMORY_LIMIT) throw new BotMemoryError(MEMORY_FULL, 409);
}

export async function remember(bot: BotRow, input: unknown): Promise<RememberResult> {
  const body = (input ?? {}) as Record<string, unknown>;
  const source = await currentTurnSource(bot.taskId);
  let change: BotMemoryChangeView;
  let message: string;
  if (body.action === "add") {
    const text = await checkedMemoryText(body.text);
    const unrelated = new Set(Array.isArray(body.unrelatedTo) ? body.unrelatedTo.filter((no) => Number.isInteger(no)) as number[] : []);
    const snapshot = await activeMemories(bot.id);
    refuseSameOrFull(snapshot, text);
    // 近义那一路要等模型，放在事务外面算；落库时只认那几条现在还在、还是那句话。
    const near = await similarForAdd(bot, text, snapshot);
    change = await commit(bot, { op: "add", actor: "bot", source }, (rows) => {
      const active = rows.filter((row) => row.status === "active");
      refuseSameOrFull(active, text);
      const current = new Map(active.map((row) => [row.id, row.text] as const));
      const similar = near.filter((row) => current.get(row.id) === row.text && !unrelated.has(row.no));
      if (similar.length) {
        throw new BotMemoryError(
          `没记下：已有记忆里这几条跟它意思相近 —— ${quoted(similar)}。`
          + `说的是同一件事就用 edit 改写其中一条，把新内容并进去；确实是另一件事，就再 add 一次并带上 unrelatedTo: [${similar.map((row) => row.no).join(", ")}]。`,
          409, similar.map((row) => ({ no: row.no, text: row.text })),
        );
      }
      return [{ text, status: "active" }];
    });
    message = `记下了 #${change.entries[0]!.no}。`;
  } else if (body.action === "edit") {
    const no = noOf(body.no);
    const text = await checkedMemoryText(body.text);
    change = await commit(bot, { op: "edit", actor: "bot", source }, (rows) => {
      const row = liveByNo(rows, no);
      if (row.text === text) throw new BotMemoryError(`#${no} 已经是这句话了。`);
      return [{ memoryId: row.id, text, status: "active" }];
    });
    message = `改好了 #${no}。`;
  } else if (body.action === "delete") {
    const no = noOf(body.no);
    change = await commit(bot, { op: "delete", actor: "bot", source, reason: typeof body.reason === "string" ? body.reason.slice(0, 200) : null }, (rows) => {
      const row = liveByNo(rows, no);
      return [{ memoryId: row.id, text: row.text, status: "archived" }];
    });
    message = `删掉了 #${no}（进了归档，用户可以找回）。`;
  } else {
    throw new BotMemoryError("action 只能是 add、edit 或 delete");
  }
  const count = (await activeMemories(bot.id)).length;
  if (body.action === "add") maybeTidyMemory(bot, count);
  return { change, message: `${message}现在 ${count}/${BOT_MEMORY_LIMIT} 条。`, count, limit: BOT_MEMORY_LIMIT };
}
