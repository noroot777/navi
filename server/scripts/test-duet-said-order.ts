// 人说的话在讨论记录里排在哪儿（duet/said-order.ts）：记录只往末尾追加，补写晚了的那句读出来要在它引出的回答前面。
//
// 跑法（自带临时库）：npm -w server run test:duet-gate-version（排在它后面）
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { releaseTmpDb } from "./tmp-db.js";

const root = mkdtempSync(join(tmpdir(), "navi-duet-said-order-"));
process.env.NAVI_DB = join(root, "navi.db");
process.env.NAVI_RUNS_DIR = join(root, "runs");

let failure: unknown = null;
try {
  const { db, ensureSchema } = await import("../src/db/index.js");
  const { projects, tasks } = await import("../src/db/schema.js");
  const { recordUserTurn, wholeRecord, withUnrecorded } = await import("../src/duet/heard-lines.js");
  const { dropUnfinished } = await import("../src/duet/record.js");
  const { readRows } = await import("../src/duet/transcript-file.js");
  const { readDuetTurns } = await import("../src/duet/transcript-reads.js");
  const { duetContextAround } = await import("../src/user-messages-pick.js");

  await ensureSchema();
  const at = new Date().toISOString();
  const transcript = (id: string) => join(root, "runs", id, "transcript.jsonl");
  const rows = (id: string) => readRows(id) as { text?: string }[];
  await db.insert(projects).values({ id: "p", name: "duet order", repoPath: root, apiKeys: null, createdAt: at });
  await db.insert(tasks).values({ id: "late-line", projectId: "p", title: "先后", body: "", mode: "duet", status: "done", createdAt: at, updatedAt: at } as never);
  mkdirSync(join(root, "runs", "late-line"), { recursive: true });
  writeFileSync(transcript("late-line"), ["A", "B"].map((speaker) => JSON.stringify({ round: 1, speaker, text: "[可收敛]" })).join("\n") + "\n");

  // 那一轮答完了,人的话才补上:记录里、还没补上时读出来的,都排在它起的那一轮前面;重新开场前的同一轮不算。
  const id = "late-line";
  const spoke = (round: number, speaker: string, text: string) => JSON.stringify({ round, speaker, text });
  appendFileSync(transcript(id), [
    spoke(2, "A", "上一场"), spoke(1, "A", "重开 A"), spoke(1, "B", "重开 B"),
    JSON.stringify({ type: "duet.progress", round: 2, speaker: "A", phase: "start" }), spoke(2, "A", "答"), spoke(2, "synthesis", "方案"), spoke(3, "A", "再答"),
  ].join("\n") + "\n");
  const line = { round: 2, speaker: "user" as const, text: "问", at, kind: "inject" as const, noteId: "late-note" };
  const order = ["[可收敛]", "[可收敛]", "上一场", "重开 A", "重开 B", "问", "答", "方案", "再答"];
  const texts = (list: { text?: string }[]) => list.flatMap((row) => row.text ?? []);
  assert.deepEqual(texts(withUnrecorded(readRows(id), [line])), order, "还没补上");
  await recordUserTurn(id, line);
  assert.deepEqual(texts(await readDuetTurns(id) as { text?: string }[]), order, "补上了");
  assert.equal(duetContextAround(readFileSync(transcript(id), "utf8"), 0).after?.text, "答", "「我说过的话」取到的是它引出的回答");
  await recordUserTurn(id, { ...line, round: 4, text: "又问", noteId: "next-note" });
  assert.equal((await readDuetTurns(id) as { text?: string }[]).at(-1)!.text, "又问", "新起的一轮照旧接在末尾");
  // 一场从哪儿开始按字节记着:上一场的话在新的一场开了之后才补上,边界不动,也不算进新的这一场,撤没说完的那几行时还留着。
  const from = statSync(transcript(id)).size;
  const run = { from, since: new Date(Date.now() + 1).toISOString(), ended: false };
  await new Promise((resolve) => setTimeout(resolve, 5));
  appendFileSync(transcript(id), `${spoke(1, "A", "新开 A")}\n${JSON.stringify({ round: 1, speaker: "B", text: "半截", cut: true })}\n${JSON.stringify({ ...line, noteId: "earlier", text: "上一场问的" })}\n`);
  await db.update(tasks).set({ duetHeardLines: JSON.stringify([{ ...line, noteId: "earlier-2" }]) }).where(eq(tasks.id, id));
  assert.deepEqual(texts((await wholeRecord(id, run)).rows), ["新开 A", "半截"]);
  dropUnfinished(id, run, false);
  assert.deepEqual([texts((await wholeRecord(id, run)).rows), texts(rows(id)).slice(-2)], [["新开 A"], ["新开 A", "上一场问的"]]);
  console.log("✓ 补写晚了的那句排在它引出的回答前面；上一场的不算进这一场，这一场的起点也不动");
} catch (error) {
  failure = error;
} finally {
  await releaseTmpDb();
  rmSync(root, { recursive: true, force: true });
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
process.exit(0);
