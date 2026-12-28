// **没有放行闸的旧行，不许按「没开工」结算**（src/monitor-adopt.ts 的 `startedBehindGate`）。
//
// Windows 上的旧版本没有放行闸：navi 死在「落了身份」和「回填 pid」之间时，库里剩一行 pid 空着的记录，而命令可能已经
// 在跑。升级之后程序有闸了，证明不了那一行当初也有 —— 所以有没有闸是行上自己记的事实。这里让同一个现场有闸、没闸各走
// 一遍接回、删除和开机清扫。
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import {
  db, dbClient, debtRow, detachAllMonitors, insertMonitorRow, isPidAlive, makeTask, monitors, startMonitor, stopMonitor, tasks, teardown,
} from "./monitors-fixture.js";
import { intentRow, markedProcess, readRow, reapStrays } from "./monitor-intent-fixture.js";

const { deleteTaskCompletely } = await import("../src/task-delete-routes.js");
const { startedBehindGate } = await import("../src/monitor-adopt.js");
const { monitorSpawnIdentityPath } = await import("../src/monitor-spawn.js");
const { reclaimUnconfirmedStops } = await import("../src/monitor-reclaim.js");
const { reattachMonitors } = await import("../src/monitors.js");

/** 一条 pid 空着的意图行，身份边条上那个号现在是个不相干的进程。 */
async function scene(spawnGated: boolean | null) {
  const taskId = await makeTask({ status: "running" });
  const stranger = markedProcess(`someone-else-${process.pid}-${Date.now()}`);
  const id = await intentRow(taskId, `gate-${spawnGated}-${process.pid}-${Date.now()}`, stranger);
  await db.update(monitors).set({ spawnGated }).where(eq(monitors.id, id));
  return { taskId, id, stranger, sidecar: monitorSpawnIdentityPath((await readRow(id))!.logPath) };
}
const finishTask = (taskId: string) => db.update(tasks).set({ status: "done" }).where(eq(tasks.id, taskId));

try {
  // ① 接回：壳已经不在。有闸 = 没开工，干净判掉；没闸 = 线索和责任都留着，话也说得不一样。
  const gated = await scene(true);
  assert.equal((await reattachMonitors()).lost, 1);
  assert.match((await readRow(gated.id))!.endedReason ?? "", /没有真正开工/);
  assert.equal(existsSync(gated.sidecar), false);
  assert.equal(await debtRow(gated.id), undefined, "没开工就没有责任");

  const legacy = await scene(false);
  assert.equal((await reattachMonitors()).lost, 1);
  const lost = (await readRow(legacy.id))!;
  assert.match(lost.endedReason ?? "", /可能还在后台跑着/);
  assert.doesNotMatch(lost.endedReason ?? "", /没有真正开工/, "证不出的事不许说");
  assert.equal(existsSync(legacy.sidecar), true, "边条是唯一的线索，不许撤");
  const debt = await debtRow(legacy.id);
  assert.equal(debt?.pid, legacy.stranger, "责任落在边条上那个号");
  assert.equal(debt?.closedAt, null);
  assert.equal(isPidAlive(legacy.stranger), true, "那个号现在是别人的，一刀都不许下");

  // ② 边条没了：没闸的行手里没有落点，删除不许放行，开机清扫也还看得见它；有闸的行照常删得掉。
  const kept = await scene(false);
  const gone = await scene(true);
  for (const s of [kept, gone]) {
    rmSync(s.sidecar);
    await finishTask(s.taskId);
    await db.update(monitors).set({ status: "lost" }).where(eq(monitors.id, s.id));
  }
  await dbClient.execute(`DELETE FROM monitors WHERE id NOT IN ('${kept.id}', '${gone.id}')`);
  assert.equal(await reclaimUnconfirmedStops(), 1, "开机只重问没闸的那一条");
  await assert.rejects(() => deleteTaskCompletely(kept.taskId), /不能销毁它们的身份记录/);
  assert.ok(await readRow(kept.id), "行留着");
  await deleteTaskCompletely(gone.taskId);
  assert.equal(await readRow(gone.id), undefined);

  // ③ 旧版本写的行这一列是空的：Windows 那时没有闸，别处一直有。新起的都记成有。
  const old = (await readRow(await insertMonitorRow(await makeTask())))!;
  assert.equal(old.spawnGated, null);
  assert.equal(startedBehindGate(old), process.platform !== "win32");
  const made = await startMonitor({ taskId: await makeTask(), command: "echo 1" });
  assert.ok(made.ok);
  assert.equal((await readRow(made.monitor.id))!.spawnGated, true);
  await stopMonitor(made.monitor.id);
  console.log("✓ 旧版本没有闸的行：接回、删除、开机清扫都不当成没开工；有闸的照旧干净判掉");
} finally {
  detachAllMonitors();
  await reapStrays();
  await teardown();
}
