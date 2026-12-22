// 侧栏一行怎么说冲突（lib/taskLook.ts）：做完了、和目标分支有冲突，圆点照旧是「等你验收」，行尾写「有冲突」；
// 交给它解了就不再催，没解掉、没送到又回来；前置在解冲突时，等着开工的那条说得出在解和谁的。
import assert from "node:assert/strict";
import { taskLook } from "../src/lib/taskLook.ts";

const at = "2026-08-20T01:00:00.000Z";
const conflict = (handoff = null) => ({ targetBranch: "main", conflictFiles: ["a.ts", "b.ts"], handoff });
const look = (over) => taskLook({ id: "conflict", parentId: null, mode: "single", status: "done", updatedAt: at, endedAt: at, ...over });

const marked = look({ mergeConflict: conflict() });
assert.deepEqual(
  [marked.indicator, marked.word, marked.detail, marked.phrase.tone],
  ["unaccepted", "有冲突", "和 main 有冲突，2 个文件", "ask"],
);
assert.equal(look({}).word, null, "没有冲突：行尾什么都不写");
for (const state of ["queued", "working"]) {
  assert.equal(look({ mergeConflict: conflict({ at, state, note: null }) }).word, null, `交给它了就不再催：${state}`);
}
const failed = look({ mergeConflict: conflict({ at, state: "failed", note: "分组停着" }) });
assert.equal(failed.word, "有冲突");
assert.match(failed.detail, /没送到：分组停着/);
assert.equal(look({ mergeConflict: conflict({ at, state: "ended", note: null }) }).word, "有冲突", "没解掉：又回来");
assert.equal(look({ mergeConflict: conflict(), question: "问你", status: "paused" }).word, "等你答复", "明着问你的先说");

const resolving = {
  taskId: "pre", title: "前置甲", step: "resolving", round: null, movedOn: false,
  resolving: { with: ["「前置乙」"], review: true },
};
const waiting = { prerequisites: [resolving], dependents: [], waiting: true, blocked: null, conflict: null, launched: false, holdup: null };
assert.equal(look({ status: "backlog", prerequisites: waiting }).say, "前置「前置甲」正在解和「前置乙」的冲突");

console.log("conflict look: mark, silence while in hand, return on failure, waiting on a resolving prerequisite passed");
