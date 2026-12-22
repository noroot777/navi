// 把登记好的那份冲突交接送进任务自己的会话（账在 conflict-ledger.ts）。
//
// 每一档都先落账再动手：排到队头、拿着回合锁时先从 queued 换成 delivering，换不过去（被停掉了、别处已经在送）
// 就一个字都不送。进程死在这中间，重启后看会话里有没有那句话来定（conflict-recovery.ts），不会再送第二遍。
//
// 投递失败（撤回、启动抛错、协议层拒收）一律写进时间线并记成没送到 —— 这条路径最怕的就是「没人知道它没醒」。
// 只有「排到时回合被别人先占了」是瞬时的，原样排回去等下一个空闲窗口。
import { continueWhenIdle } from "./runs.js";
import { conflictHandoff, dropConflictHandoff, moveConflictHandoff, type ConflictHandoffRow } from "./conflict-ledger.js";
import { conflictGone, conflictHandoffChanged, settleConflictHandoff } from "./conflict-settle.js";
import { taskBranchHead, taskRepo } from "./merge-conflict-check.js";
import { alertLine, appendTaskTimeline } from "./task-timeline.js";

const inFlight = new Set<string>();
export const isDeliveringConflict = (id: string): boolean => inFlight.has(id);

const log = (row: ConflictHandoffRow, what: string) => (error: unknown) =>
  console.error(`[navi] 冲突交接${what} task=${row.taskId}:`, error);

export function deliverConflictHandoff(row: ConflictHandoffRow): void {
  if (inFlight.has(row.id)) return;
  inFlight.add(row.id);
  const done = () => { inFlight.delete(row.id); };
  const failed = async (why: string) => {
    done();
    const moved = await moveConflictHandoff(row.id, ["queued", "delivering"], { phase: "failed", note: why });
    if (!moved) return;
    await appendTaskTimeline(row.taskId, alertLine(`冲突交接失败：没能叫醒该任务解冲突（${why}）。${manualHint(row)}`));
    await conflictHandoffChanged(moved);
  };
  const landed = async (note: string | null) => {
    done();
    const moved = await moveConflictHandoff(row.id, ["delivering"], { phase: "delivered", note });
    if (moved) await conflictHandoffChanged(moved);
    // 回执可能比那一轮的结束还晚：结束那一刻还不是 delivered，没人结算过它。
    await settleConflictHandoff(row.taskId);
  };
  // byBackend：占真人回合，但字是后端写的 —— 别混进「我发的追问」里。
  continueWhenIdle(row.taskId, row.prompt, { byBackend: true, deliveryKey: row.id }, async (why, failure) => {
    if (failure === "superseded") return done();
    if (failure === "turn-taken") {
      done();
      const again = await moveConflictHandoff(row.id, ["queued", "delivering"], { phase: "queued" });
      if (again) deliverConflictHandoff(again);
      return;
    }
    await failed(why);
  }, {
    onAccepted: () => landed(null),
    onRefused: () => failed("输入被拒收"),
    // 说不清送没送到：不重投；那一轮已经结束，按代码看解没解掉，没解掉就带着这句话交给用户。
    onUnconfirmed: () => landed("没拿到任务收下的回执"),
  }, () => claimDelivery(row));
}

/** 起跑前最后一问：这一份还该送吗。拿着回合锁问，问完到送出之间插不进别的回合。返回理由 = 不送了。 */
async function claimDelivery(row: ConflictHandoffRow): Promise<string | null> {
  const current = await conflictHandoff(row.id);
  if (current?.phase !== "queued") return "这份冲突交接已经不用送了";
  if (await stale(current)) {
    if (row.kind === "prerequisite") await dropConflictHandoff(row.id);
    else await moveConflictHandoff(row.id, ["queued"], { phase: "resolved" });
    void conflictHandoffChanged(current).catch(log(row, "作废后重发失败"));
    return "登记之后代码变了，这份冲突不作数了";
  }
  const claimed = await moveConflictHandoff(row.id, ["queued"], { phase: "delivering" });
  if (!claimed) return "这份冲突交接已经不用送了";
  void conflictHandoffChanged(claimed).catch(log(row, "状态重发失败"));
  return null;
}

/**
 * 登记之后、送出之前局面变没变。前置那一种任何一条任务的分支动了都作废重判（有没有冲突、该谁解都可能不同）；
 * 目标分支那一种只在冲突真的没了时作废。
 */
async function stale(row: ConflictHandoffRow): Promise<boolean> {
  const repo = (await taskRepo(row.taskId))?.repo;
  if (!repo) return false;
  if (row.kind === "target") return conflictGone(row, repo);
  if (await taskBranchHead(repo, row.taskId) !== row.sourceCommit) return true;
  for (const party of row.others) {
    if (party.kind !== "task") continue;
    const head = await taskBranchHead(repo, party.id);
    if (head && head !== party.commit) return true;
  }
  return false;
}

/** 没叫醒时给用户的手动办法。 */
function manualHint(row: ConflictHandoffRow): string {
  if (row.kind === "prerequisite") return "可以在等着开工的那条任务上点「再解一次」。";
  const [party] = row.others;
  const ref = party && party.name !== party.branch ? party.commit : party?.branch;
  return `请手动点运行或直接回复它，让它在自己的任务分支上 \`git merge ${ref}\` 解掉冲突后再点验收。`;
}
