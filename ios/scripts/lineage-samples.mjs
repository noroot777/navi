// 派出去的任务收在谁下面、行尾那个数和颜色、旧的收不收：答案都由电脑侧栏那几个文件现算（web/src/workspace/、web/src/lib/），
// Swift 那边（Tests/LineageTests.swift）照着对。
import { source } from "./shared-source.mjs";

export async function lineageSamples({ task, ago, NOW }) {
  const { buildDispatchForest, sortRootsByLatest, keepForestVisible } = await source("web/src/workspace/dispatchForest.ts");
  const { dispatchFacts, dispatchTally } = await source("web/src/lib/dispatchTree.ts");
  const { createDispatchView, dispatchBranch, dispatchPath } = await source("web/src/lib/dispatchFamily.ts");
  const { orderedListTasks } = await source("shared/src/task-order.ts");
  const { TASK_PREVIEW_MAX_AGE_MS } = await source("web/src/workspace/taskTreeModel.ts");
  const { keepVisibleFor, previewTasksByAge } = await source("mobile/src/lib/taskTree.ts");
  const ids = (rows) => rows.map((row) => row.id);

  const named = (rows) => {
    const at = new Map(Object.entries(rows).map(([name, more]) => [name, task({ title: name, ...more })]));
    for (const row of at.values()) {
      for (const key of ["dispatchedBy", "parentId"]) if (at.has(row[key])) row[key] = at.get(row[key]).id;
    }
    return [...at.values()];
  };
  const settled = { stage: "accepted", updatedAt: ago(80) };
  const asking = { status: "paused", question: "选哪个？", updatedAt: ago(70) };
  const lists = [
    // 三层，最底下在等答复：最顶上那条多旧都不收。
    named({ 顶: settled, 中: { ...settled, dispatchedBy: "顶" }, 底: { ...asking, dispatchedBy: "中" }, 旁: { updatedAt: ago(1), stage: "accepted" } }),
    // 名下刚动过：排到前面，也不收。
    named({ 顶: settled, 子: { stage: "accepted", updatedAt: ago(0.5), dispatchedBy: "顶" }, 旁: { updatedAt: ago(1), stage: "accepted" }, 旧: settled }),
    // 归档了的父任务、删了的父任务、别的项目的父任务。
    named({
      归档的: { ...settled, archived: true, archivedAt: ago(3) }, 甲: { status: "running", dispatchedBy: "归档的" }, 归档的子: { ...settled, archived: true, archivedAt: ago(3), dispatchedBy: "归档的" },
      乙: { status: "failed", dispatchedBy: "删了的" }, 别处: { projectId: "other" }, 丙: { status: "running", dispatchedBy: "别处" }, 丁: { projectId: "other", dispatchedBy: "甲", ...asking },
    }),
    // 中间那层归档了照样往下找，数是 0 也带着。
    named({ 顶: settled, 中: { ...settled, archived: true, dispatchedBy: "顶" }, 底: { status: "failed", updatedAt: ago(70), dispatchedBy: "中" }, 旁: { updatedAt: ago(1) } }),
    // 分组：同组收起来，别的组、没分组的在自己那儿单独成行；隔着别组那一层的照样收。
    named({
      顶: { groupId: "g1" }, 同组: { groupId: "g1", dispatchedBy: "顶" }, 别组: { groupId: "g2", status: "running", dispatchedBy: "顶" }, 隔一层: { groupId: "g1", dispatchedBy: "别组" },
      没分组: { dispatchedBy: "顶", status: "queued" }, 没分组的子: { dispatchedBy: "没分组", ...settled },
    }),
    // 置顶：父任务在，置顶的子任务也收着；父任务不在才自己进置顶。
    named({ 顶: { ...settled }, 置顶的子: { ...settled, pinnedAt: 3, dispatchedBy: "顶" }, 置顶: { ...settled, pinnedAt: 9 }, 子: { dispatchedBy: "置顶", status: "running" }, 孤: { ...settled, pinnedAt: 5, dispatchedBy: "删了的" }, 旁: {} }),
    // 成环、自己派自己。
    named({ 甲: { dispatchedBy: "乙" }, 乙: { dispatchedBy: "甲", status: "running" }, 丙: { dispatchedBy: "乙" }, 自己: { dispatchedBy: "自己" } }),
    // 环上拆到顶层的那条自己在跑，多旧都不收。
    named({ 甲: { dispatchedBy: "乙", status: "running", updatedAt: ago(48) }, 乙: { ...settled, dispatchedBy: "甲" }, 旁: { updatedAt: ago(1) } }),
    // 接力出去的不留行，它名下的上来；老电脑不说谁派的，照旧平铺。
    named({ 顶: { handoff: { direction: "out", pending: false } }, 子: { dispatchedBy: "顶" }, 平铺: {} }),
  ];

  // 再随手造一批：各种状态、层数、归档、分组、置顶、脏数据混在一起。种子定死，每次一样。
  let seed = 20261231;
  const roll = (n) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % 65536 % n;
  const pick = (list) => list[roll(list.length)];
  const states = [
    {}, { stage: "accepted" }, { stage: "accepted" }, { stage: "accepted" }, { status: "canceled" }, { status: "running" }, { status: "queued" }, { status: "backlog" }, { status: "failed" }, { status: "paused" },
    { status: "paused", question: "？" }, { stage: "verify_failed" }, { disputeOpen: true }, { status: "awaiting_review" }, { status: "running", upstreamStalled: true }, { monitorRunning: true }, { acceptGateRunning: true },
    { status: "backlog", prerequisites: { prerequisites: [], dependents: [], waiting: true, holdup: null, blocked: null, conflict: null, launched: false } }, { mergeConflict: { targetBranch: "main", conflictFiles: ["a"], handoff: null } },
  ];
  for (let round = 0; round < 80; round += 1) {
    const rows = Array.from({ length: 4 + roll(14) }, () => task({
      ...pick(states), createdAt: ago(100 + roll(20)), updatedAt: ago(1 + roll(60)), groupId: pick([null, null, "g1", "g2"]), projectId: roll(8) ? "p" : "other",
      ...(roll(5) ? {} : { archived: true, archivedAt: ago(roll(50)) }), ...(roll(7) ? {} : { pinnedAt: 1 + roll(4) }), ...(roll(12) ? {} : { handoff: { direction: "out", pending: !roll(2) } }),
    }));
    for (const [at, row] of rows.entries()) {
      if (roll(4)) row.dispatchedBy = roll(12) ? rows[roll(roll(6) ? Math.max(1, at) : rows.length)].id : "没有这条";
      if (!roll(12)) { const lead = pick(rows); if (lead !== row && !lead.parentId) { lead.mode = "team"; row.parentId = lead.id; } }
    }
    lists.push(rows);
  }

  return lists.map((tasks) => {
    const facts = dispatchFacts(tasks);
    const view = createDispatchView(tasks);
    const kept = keepVisibleFor(tasks);
    const keep = (row) => kept(row) || view.look(row).below !== null || facts.needsYou(row.id);
    const listed = orderedListTasks(tasks.filter((row) => row.projectId === "p"));
    const shape = (key, rows, forest) => {
      const roots = rows.filter((row) => !forest.nested.has(row.id));
      const all = [...roots.filter((row) => row.pinnedAt != null), ...sortRootsByLatest(forest, roots.filter((row) => row.pinnedAt == null))];
      const shown = new Set(ids(previewTasksByAge(all, NOW, keepForestVisible(forest, keep, TASK_PREVIEW_MAX_AGE_MS, () => NOW)).visible));
      return { key, all: ids(all), shown: ids(all.filter((row) => shown.has(row.id))), members: ids(rows) };
    };
    const whole = buildDispatchForest(listed, tasks);
    const own = (key, rows) => shape(key, rows, buildDispatchForest(rows, tasks));
    const loose = listed.filter((row) => row.groupId === null);
    return {
      now: new Date(NOW).toISOString(), tasks,
      recent: [shape("pinned", listed.filter((row) => row.pinnedAt != null), whole), shape("rest", listed.filter((row) => row.pinnedAt == null), whole)].filter((section) => section.all.length),
      batches: [...["g1", "g2"].map((key) => own(key, listed.filter((row) => row.groupId === key))), ...(loose.length ? [own("loose", loose)] : [])],
      rows: tasks.map((row) => ({
        id: row.id, count: dispatchTally(facts, row.id), below: view.look(row).below,
        children: ids(dispatchBranch(row, tasks).children.get(row.id) ?? []), parent: dispatchPath(row, tasks).at(-2)?.id ?? null,
      })),
    };
  });
}
