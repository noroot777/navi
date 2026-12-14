// 给 head 列出现之前写下的记忆补上版本关系（bot_memories.head、历史 entries 里的 `prev`，见 schema-bot-memory.ts）。
//
// 撤销靠「这条现在是哪次改动写成的」认有没有人动过（bot/memory-store.ts 顶部）。老库两样都没有：head 全是空、
// entries 没有 prev。空不能当成「新增之前那个空版本」——那样每条老记忆都会被当成还停在最初，撤销会越过后来的
// 改写把它覆盖掉。所以加列的同一笔事务里，按落库先后把每个 Bot 的历史重放一遍，照新规矩重建 head 和 prev：
//
//  · 真改动：prev = 重放到这里时那条的 head，head = 这次；
//  · 撤销：照新规矩，被撤的那次此刻得还是链尾、每条记忆的 head 得对得上（撤掉要是它本身，做回要是它之前那次）。
//    老规矩只比正文，可能越过了中间的改动、也可能对同一次撤了两回 —— 对不上的那几条记忆，head 记成一个「断了」的
//    记号（`LEGACY_BROKEN` 开头，每次各不相同），之后凡是要拿它跟某次改动比的撤销 / 做回一律拒；
//  · 重放完再跟库里那条现在的正文、状态核一遍，对不上也记成断了。
//
// 断了只挡「越过它的撤销」：在它之后的新改动照常写、照常能撤（撤回来就回到那个断了的记号上）。
import type { Client, Transaction } from "./node-sqlite-client.js";

export const LEGACY_BROKEN = "legacy-broken:";

type State = { text: string; status: string } | null;
type Entry = { memoryId: string; no: number; before: State; after: State; prev?: string | null };
type Change = { id: string; botId: string; op: string; entries: Entry[]; undoOf: string | null };

/** 加 head 列；列是这一次新加的，就在同一笔事务里把老数据的版本关系补上。 */
export async function addMemoryHeads(client: Client): Promise<void> {
  const transaction = await client.transaction("write");
  try {
    const columns = (await transaction.execute("PRAGMA table_info(bot_memories)")).rows;
    if (!columns.some((column) => column.name === "head")) {
      await transaction.execute("ALTER TABLE bot_memories ADD COLUMN head TEXT");
      await rebuildHeads(transaction);
    }
    await transaction.commit();
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
}

async function rebuildHeads(transaction: Transaction): Promise<void> {
  const changes: Change[] = (await transaction.execute("SELECT id, bot_id, op, entries, undo_of FROM bot_memory_changes ORDER BY rowid")).rows
    .map((row) => ({
      id: String(row.id), botId: String(row.bot_id), op: String(row.op),
      entries: JSON.parse(String(row.entries)) as Entry[], undoOf: row.undo_of === null ? null : String(row.undo_of),
    }));
  const byId = new Map(changes.map((change) => [change.id, change] as const));
  const head = new Map<string, string | null>();
  const expected = new Map<string, State>();
  const undone = new Set<string>();
  let broken = 0;
  const breakHead = (memoryId: string) => { head.set(memoryId, `${LEGACY_BROKEN}${memoryId}:${broken++}`); expected.delete(memoryId); };
  const set = (memoryId: string, to: string | null, state: State) => { head.set(memoryId, to); expected.set(memoryId, state); };

  for (const change of changes) {
    for (const entry of change.entries) entry.prev = head.get(entry.memoryId) ?? null;
    if (change.op !== "undo") {
      for (const entry of change.entries) set(entry.memoryId, change.id, entry.after);
      continue;
    }
    // 撤销：顺着 undoOf 找到那次真改动，链长奇偶 = 这一下是撤掉它还是做回它（同 memory-store.ts undoMemoryChange）。
    const chain: Change[] = [];
    for (let cursor = change.undoOf ? byId.get(change.undoOf) : undefined; cursor; cursor = cursor.op === "undo" && cursor.undoOf ? byId.get(cursor.undoOf) : undefined) {
      chain.push(cursor);
      if (cursor.op !== "undo" || chain.length > 1000) break;
    }
    const root = chain.at(-1);
    const target = chain[0];
    if (!root || root.op === "undo" || !target || undone.has(target.id)) {
      change.entries.forEach((entry) => breakHead(entry.memoryId));
      continue;
    }
    undone.add(target.id);
    const retract = chain.length % 2 === 1;
    for (const entry of root.entries) {
      const prev = entry.prev ?? null;
      if (head.get(entry.memoryId) !== (retract ? root.id : prev)) breakHead(entry.memoryId);
      else if (retract) set(entry.memoryId, prev, entry.before);
      else set(entry.memoryId, root.id, entry.after);
    }
  }

  const memories = (await transaction.execute("SELECT id, text, status FROM bot_memories")).rows;
  for (const memory of memories) {
    const memoryId = String(memory.id);
    if (!head.has(memoryId)) breakHead(memoryId);
    const want = expected.get(memoryId);
    const now: State = memory.status === "retracted" ? null : { text: String(memory.text), status: String(memory.status) };
    const matches = want !== undefined && (want === null || now === null ? want === now : want.text === now.text && want.status === now.status);
    if (!matches && !head.get(memoryId)?.startsWith(LEGACY_BROKEN)) breakHead(memoryId);
    await transaction.execute({ sql: "UPDATE bot_memories SET head = ? WHERE id = ?", args: [head.get(memoryId) ?? null, memoryId] });
  }
  for (const change of changes) {
    await transaction.execute({ sql: "UPDATE bot_memory_changes SET entries = ? WHERE id = ?", args: [JSON.stringify(change.entries), change.id] });
  }
}
