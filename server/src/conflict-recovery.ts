// 冲突交接的补办：重启之后、以及每分钟一次，把停在半路的那几份接着往前推（账在 conflict-ledger.ts）。
//   queued     没送出去过：照原样送。
//   delivering 送到一半进程没了：会话里有那句话就是送到了；没有也**不再送第二遍**（写出去到落盘之间断掉，说不清
//              它收没收到），按代码看解没解掉，没解掉就交给用户再点一次。
//   delivered  在解；停下来了就结算。review_due 欠着的重新审查接着开。
// 平时由回合放锁、任务状态变化推动，这里只兜底。
import { bus } from "./bus.js";
import { activeConflictHandoff, activeConflictHandoffs, moveConflictHandoff, type ConflictHandoffRow } from "./conflict-ledger.js";
import { deliverConflictHandoff, isDeliveringConflict } from "./conflict-delivery.js";
import { conflictHandoffChanged, settleConflictHandoff } from "./conflict-settle.js";
import { wasDelivered } from "./delivery-proof.js";
import { isRepublishingView } from "./task-republish.js";
import { onTurnReleasedAlso } from "./turn-release.js";

async function push(row: ConflictHandoffRow): Promise<void> {
  if (isDeliveringConflict(row.id)) return;
  if (row.phase === "queued") return deliverConflictHandoff(row);
  if (row.phase === "delivering") {
    const note = await wasDelivered(row.taskId, row.id) ? null : "Navi 重启时正在交给它，说不清送到没有";
    const moved = await moveConflictHandoff(row.id, ["delivering"], { phase: "delivered", note });
    if (moved) await conflictHandoffChanged(moved);
  }
  await settleConflictHandoff(row.taskId);
}

export async function sweepConflictHandoffs(): Promise<void> {
  for (const row of await activeConflictHandoffs()) {
    await push(row).catch((error) => console.error(`[navi] 冲突交接补办失败 task=${row.taskId}（每分钟再试）:`, error));
  }
}

async function settleIfActive(taskId: string): Promise<void> {
  if (await activeConflictHandoff(taskId)) await settleConflictHandoff(taskId);
}

let started = false;
/** 开机调一次，排在接回在跑的回合之后（还在解的那一轮先占上锁，才不会被当成停下来了）。 */
export async function startConflictHandoffs(intervalMs = 60_000): Promise<void> {
  if (started) return;
  started = true;
  const settle = (taskId: string) => void settleIfActive(taskId).catch((error) => console.error(`[navi] 冲突交接结算失败 task=${taskId}:`, error));
  onTurnReleasedAlso(settle);
  bus.subscribe((event) => {
    if (event.type === "task.status") settle(event.taskId);
    else if (event.type === "task.updated" && !isRepublishingView(event.task.id)) settle(event.task.id);
  });
  setInterval(() => void sweepConflictHandoffs(), intervalMs).unref();
  await sweepConflictHandoffs();
}
