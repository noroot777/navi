// Bot 的「记住」工具在服务端的那一半（docs/bots.md §3）：新增 / 改写 / 删除，三件事一个入口。
//
// 新增要过三道：字数和单句（超长直接拒收）、工作状态（memory-rules.ts）、意思相近 —— Navi 先在已有记忆里
// 找意思相近的（词面 + 近义两路，memory-similar.ts），找到就把那几条退回去，要 Bot 要么改写其中一条把新内容并进去，要么在 `unrelatedTo` 里
// 逐条声明与它们无关，之后才允许新增。满了直接拒，提示先合并或删除。
// 「查过了」要对落库那一刻的本子成立：近义那一路要等模型，等的时候用户、整理、撤销都可能改了本子。所以核对时记下
// 本子的版本，落库时版本变了就按新的一版重查（commit 的 `basedOn`）；近义核对没跑成也不当作「没有相近的」，这次不记。
// `unrelatedTo` 只对退回去给它看过的那句话算数：编号还是那个、话已经被改成别的，就得重新表态。
// 改写、删除同理：编号只说明是同一条，不说明还是它看到的那句话。它这一轮看到整本（memory-prompt.ts 注入时按回合凭证
// 记下版本）之后被别人动过的那条，退回现在的样子；它看过、还要改 / 删，就带上 `was`（现在那句话）再来，对得上才做。
// 三种写都带着请求那一轮的凭证落库：回合停了、换了，旧请求一律不做（memory-store.ts commit）。
// 每次改动都记下引起它的那句对话（memory-source.ts），回复下面那行「记住了 N 条」按它算。
import { BOT_MEMORY_LIMIT, normalizeMemoryText, type BotMemoryChangeView, type BotMemorySource } from "@navi/shared/bot-memory";
import type { BotRow } from "./registry.js";
import { currentTurnSource } from "./memory-source.js";
import { similarForAdd } from "./memory-similar.js";
import {
  activeMemories, bookSnapshot, BookMovedError, BotMemoryError, changedSinceSeen, checkedMemoryText, commit, MEMORY_FULL, movedOn,
  type MemoryRow, type Transaction,
} from "./memory-store.js";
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

/** 本子一直在变时最多重查几遍。 */
const ADD_ATTEMPTS = 3;
const SHOWN_MAX = 200;
/** 退回给 Bot 看过的相近记忆：(Bot, 新的那句) → 编号 → 当时那句话。 */
const shown = new Map<string, Map<number, string>>();
const shownKey = (bot: BotRow, text: string) => `${bot.id}\u0000${text}`;

function remember409(bot: BotRow, text: string, similar: MemoryRow[]): never {
  const key = shownKey(bot, text);
  const seen = shown.get(key) ?? new Map<number, string>();
  for (const row of similar) seen.set(row.no, row.text);
  shown.delete(key);
  if (shown.size >= SHOWN_MAX) shown.delete(shown.keys().next().value!);
  shown.set(key, seen);
  throw new BotMemoryError(
    `没记下：已有记忆里这几条跟它意思相近 —— ${quoted(similar)}。`
    + `说的是同一件事就用 edit 改写其中一条，把新内容并进去；确实是另一件事，就再 add 一次并带上 unrelatedTo: [${similar.map((row) => row.no).join(", ")}]。`,
    409, similar.map((row) => ({ no: row.no, text: row.text })),
  );
}

const quoted = (rows: { no: number; text: string }[]) => rows.map((row) => `#${row.no}「${row.text}」`).join("、");

function refuseSameOrFull(active: MemoryRow[], text: string): void {
  const same = active.find((row) => row.text === text);
  if (same) throw new BotMemoryError(`已经记着这一句了（#${same.no}），不用再记。`, 409);
  if (active.length >= BOT_MEMORY_LIMIT) throw new BotMemoryError(MEMORY_FULL, 409);
}

/** 对着哪一版本子查的近义，就只许落在那一版上；落库时本子变了，按新的一版从头再查。 */
async function addChecked(bot: BotRow, text: string, unrelated: Set<number>, turn: BotTurn): Promise<BotMemoryChangeView> {
  for (let attempt = 0; attempt < ADD_ATTEMPTS; attempt += 1) {
    const { rows: snapshot, revision } = await bookSnapshot(bot.id);
    refuseSameOrFull(snapshot, text);
    const seen = shown.get(shownKey(bot, text));
    const similar = (await similarForAdd(bot, text, snapshot))
      .filter((row) => !(unrelated.has(row.no) && seen?.get(row.no) === row.text));
    if (similar.length) remember409(bot, text, similar);
    try {
      return await commit(bot, { op: "add", actor: "bot", ...turn, basedOn: revision }, () => [{ text, status: "active" }]);
    } catch (error) {
      if (!(error instanceof BookMovedError)) throw error;
    }
  }
  throw new BotMemoryError("没记下：记忆本这会儿一直在被改，核对跟不上。稍后再 add 一次。", 409);
}

/** Bot 要改、删的这条，还是不是它看到的那句话（见文件头）。 */
async function stillAsSeen(bot: BotRow, row: MemoryRow, was: unknown, turn: BotTurn, transaction: Transaction): Promise<void> {
  const again = `看过之后还要改 / 删，就带上 was: ${JSON.stringify(row.text)} 再调一次。`;
  if (was !== undefined && was !== null) {
    if (typeof was !== "string" || normalizeMemoryText(was) !== row.text) throw movedOn(row, `没做：#${row.no} 现在是「${row.text}」，不是 was 里那句。${again}`);
    return;
  }
  if (await changedSinceSeen(transaction, bot.id, row.id, turn.source, turn.turnToken)) {
    throw movedOn(row, `没做：#${row.no} 在你看到之后被改过，现在是「${row.text}」。${again}`);
  }
}

/** 发这次「记住」的那一轮：回合凭证（落库时核对它还是正在跑的那一轮）和引起它的那句对话。 */
type BotTurn = { source: BotMemorySource | null; turnToken: string | null };

/** `turnToken` = 请求带来的回合凭证（入口鉴权认过的那一个）。 */
export async function remember(bot: BotRow, input: unknown, turnToken: string | null): Promise<RememberResult> {
  const body = (input ?? {}) as Record<string, unknown>;
  const turn: BotTurn = { source: await currentTurnSource(bot.taskId), turnToken };
  let change: BotMemoryChangeView;
  let message: string;
  if (body.action === "add") {
    const text = await checkedMemoryText(body.text);
    const unrelated = new Set(Array.isArray(body.unrelatedTo) ? body.unrelatedTo.filter((no) => Number.isInteger(no)) as number[] : []);
    change = await addChecked(bot, text, unrelated, turn);
    message = `记下了 #${change.entries[0]!.no}。`;
  } else if (body.action === "edit") {
    const no = noOf(body.no);
    const text = await checkedMemoryText(body.text);
    change = await commit(bot, { op: "edit", actor: "bot", ...turn }, async (rows, transaction) => {
      const row = liveByNo(rows, no);
      await stillAsSeen(bot, row, body.was, turn, transaction);
      if (row.text === text) throw new BotMemoryError(`#${no} 已经是这句话了。`);
      return [{ memoryId: row.id, text, status: "active" }];
    });
    message = `改好了 #${no}。`;
  } else if (body.action === "delete") {
    const no = noOf(body.no);
    const reason = typeof body.reason === "string" ? body.reason.slice(0, 200) : null;
    change = await commit(bot, { op: "delete", actor: "bot", ...turn, reason }, async (rows, transaction) => {
      const row = liveByNo(rows, no);
      await stillAsSeen(bot, row, body.was, turn, transaction);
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
