// 用户裁定「把越界的那几条转成独立任务」时，真正把那个任务建出来的地方。
//
// 为什么单独一个文件：`free-review-dispute.ts` 讲的是**一条驳回的状态机**（谁能提、
// 什么时候停、用户怎么裁），这里讲的是**派生任务长什么样**（开工起点、body 里带什么、
// 回链挂在哪）。两件事各有各的判据，挤在一处会让那份状态机注释被建任务的细节淹掉。
//
// 建出来之后跟派出去的活（dispatch-suggestion-launch.ts）一个待遇：带默认审查者的预约、当场开工、
// 不进来源那条的分组。用户在裁定里选这一档，就是在派活。跟派出去不同的只有三样：正文和开工起点
// 由那一轮审查定，执行器照来源那条（task-dispatch.ts）。
import type { Task } from "@navi/shared";
import { and, eq, isNull } from "drizzle-orm";
import { settleDisputeAdvice } from "./advice/asked.js";
import { bus } from "./bus.js";
import { db } from "./db/index.js";
import { derivedTaskTitle } from "./derived-task-title.js";
import { freeReviewRounds, tasks } from "./db/schema.js";
import { freeReviewEvidenceDir, freeReviewReportPath } from "./free-review-files.js";
import { releaseFreeWorkflowAction, tryAcquireFreeWorkflowAction } from "./free-workflow-lock.js";
import { requestLaunch, sweepLaunchRequests } from "./launch-request.js";
import { carvedOutUnder } from "./task-dispatch.js";
import { appendTaskTimeline, receiptLine } from "./task-timeline.js";
import { createTasks, enrichTasks } from "./task-store.js";
import { id, now } from "./util.js";
import { DisputeStaleError, type ReviewRoundRow, type ReviewRunRow } from "./free-review-dispute.js";

type TaskRow = typeof tasks.$inferSelect;

/**
 * 派生任务的开工起点：**被审查的那一版代码的 commit**（`round.reviewedCommit`）。
 *
 * 三个候选里为什么是它：
 * - 分支名 `navi/xxxxxxxx`：钉住的是裁定那一刻的分支头，执行者驳回前后可能又提交过，
 *   已经不是报告里说的那一版。
 * - 缺省（跟随目标分支最新）：这几条意见是对着**那一版**代码提的，从别处开工连复现
 *   都做不到，接手的人第一件事就是怀疑报告写错了。
 * - `reviewedCommit`：不可变；原任务验收合并后它仍在目标分支的历史里可达。
 *
 * 取不到（老数据没有锚点）时退回缺省而不是猜一个：猜错的 base 比没有 base 更难查。
 * `mergeTargetBranch` 另外继承原任务的最终目标，所以「从哪开工」和「往哪合」是两件
 * 独立的事，冻结前者不会把后者也钉死在旧分支上。
 *
 * 那一版里带着原任务还没合入的代码，而提交号认不出是谁的分支，所以另把原任务记成父任务
 * （`baseTaskId`）：派生任务先做完时，验收会等原任务先合入，不会把它没验收的改动一起带进去。
 */
function baseOf(round: ReviewRoundRow): string | null {
  return round.reviewedCommit ?? null;
}

/**
 * 只是个临时名：它说得出从哪来，说不出要做什么。正式的名字由接手的智能体开工时照正文起（`autoTitle`，同回复框里
 * 「派出去」）—— 那几条具体是什么只写在执行者那段长篇依据里，截开头当标题截到的多半是「第 1 条成立，但…」。
 */
function titleOf(source: TaskRow, round: number): string {
  return derivedTaskTitle(source.title, `承接第 ${round} 轮审查的越界意见`);
}

function bodyOf(
  source: TaskRow,
  run: ReviewRunRow,
  round: ReviewRoundRow,
  deferReason: string,
  note: string | null,
): string {
  const report = freeReviewReportPath(source.id, run.id, round.round);
  const dir = freeReviewEvidenceDir(source.id, run.id, round.round);
  return `承接任务「${source.title}」第 ${round.round} 轮审查里的几条意见。\n\n` +
    // 不在这里替那几条意见归因（原先写死成「多半是那一轮修复自己引入的衍生问题」）：越界
    // 有三种形态，无关模块和基线既有这两种跟「修复引入」毫无关系，写死一种会让接手的人
    // 拿着一句错的因果去读报告。真正的理由在下面执行者逐条写的那一段里，照它读就够了。
    `这些意见**审查者说得对、依据也可复现**，只是它们偏离了原任务要做的那件事，所以用户\n` +
    `裁定把它们从原任务挪出来单独做，而不是让原任务一路改到自己的边界之外。\n` +
    `原任务不需要你动，也不要重新打开它。\n\n` +
    `原任务：${source.id}\n审查链：${run.id} · 第 ${round.round} 轮（审查者：${run.reviewerName}）\n` +
    `审查报告：[report.md](${report})\n证据目录：${dir}\n` +
    (round.reviewedCommit ? `被审查的那一版：${round.reviewedCommit}\n` : "") +
    `\n执行者逐条给出的「为什么它属于本任务之外」：\n\n${deferReason}\n\n` +
    // 用户裁定时写的要点必须跟着搬过来：它多半是「转走，但按辩论里那个方案做」这类
    // 只有裁定人能定的话。留在原任务上的话，真正干这几条活的人一个字都看不到。
    (note ? `用户裁定转出时写给你的要点（以这段为准）：\n\n${note}\n\n` : "") +
    "请完整读取报告，**只处理上面列出的那几条**；报告里其余部分要么原任务已经改掉、" +
    "要么被用户裁定作废，不在本任务范围内。";
}

/**
 * 把一条「等着裁定、且执行者提了转出」的驳回落成 `deferred` + 一个派生任务，当场开工。
 *
 * 裁定、任务、审查预约、开工请求**同一笔事务**落库，而不是 upheld 那种「裁定先落账、副作用
 * 失败只记一笔」：upheld 的副作用（发修复消息）在面板上有第二个入口能补，这里没有——留下
 * 一条写着「已转独立任务」却没有任务的记录，比让用户重点一次糟得多。反过来也一样：任务已经
 * 在跑、裁定却退回去了，再点一次就是两个任务改同一处。
 */
export async function deferOpenDispute(
  source: TaskRow,
  open: { run: ReviewRunRow; round: ReviewRoundRow },
  note: string | null = null,
): Promise<Task> {
  const { run, round } = open;
  // 规矩③：执行者没有逐条写明越界依据，就没有这个出口。凭空的 deferred 裁定等于
  // 把「转独立任务」变成一条谁都能按的免修按钮。
  const deferReason = round.disputeDeferReason?.trim();
  if (!deferReason) {
    throw new Error(
      "执行者没有提出「这几条超出本任务边界」，不能转成独立任务；" +
      "要让它不改就用「这一轮不用改了」，要让它照改就用「让它接着改」",
    );
  }
  if (!tryAcquireFreeWorkflowAction(source.id)) throw new Error("当前已有自由工作流操作正在进行");
  try {
    // 幂等：重复裁定（用户手点两下、响应丢了重来）回到同一个任务，不建第二个。
    const existingId = (await db.select({ taskId: freeReviewRounds.disputeDeferredTaskId })
      .from(freeReviewRounds).where(eq(freeReviewRounds.id, round.id))).at(0)?.taskId;
    if (existingId) {
      const existing = (await db.select().from(tasks).where(eq(tasks.id, existingId))).at(0);
      if (existing) return (await enrichTasks([existing]))[0]!;
    }

    const at = now();
    const taskId = id();
    const base = baseOf(round);
    let committed = false;
    try {
      // 从原任务里切出来的，就收在原任务下面（task-dispatch.ts）。
      await createTasks([carvedOutUnder(source, {
        id: taskId,
        projectId: source.projectId,
        groupId: null,
        parentId: null,
        title: titleOf(source, round.round),
        body: bodyOf(source, run, round, deferReason, note),
        mode: "single",
        status: "backlog",
        labels: source.labels,
        dependsOn: "[]",
        resumeDependsOn: "[]",
        agentType: source.agentType,
        executorId: source.executorId,
        ownerUserId: source.ownerUserId, // 派生任务继承源任务的归属(§八)
        model: source.model,
        reasoningEffort: source.reasoningEffort,
        autoTitle: true,
        createdAt: at,
        updatedAt: at,
        useWorktree: source.useWorktree,
        worktreeBase: base,
        baseTaskId: base ? source.id : null,
        mergeTargetBranch: source.mergeTargetBranch,
        originTaskId: source.id,
        workflowMode: "free",
        review: "default",
      })], undefined, undefined, [], [], {
        before: async (transaction) => {
          const claimed = await transaction.update(freeReviewRounds)
            .set({
              disputeResolution: "deferred", disputeResolvedAt: at, disputeResolutionNote: note,
              disputeDeferredTaskId: taskId, disputeRuledBy: "user",
            })
            .where(and(
              eq(freeReviewRounds.id, round.id),
              isNull(freeReviewRounds.disputeResolution),
              isNull(freeReviewRounds.disputeSupersededAt),
            ))
            .returning({ id: freeReviewRounds.id });
          if (!claimed.length) throw new DisputeStaleError("这一轮驳回已经被裁定过了");
          await settleDisputeAdvice(transaction, source.id, { runId: run.id, round: round.round }, "deferred");
        },
        after: (transaction) => requestLaunch([taskId], { source: "run", actingUserId: source.ownerUserId }, transaction),
        onCommitted: () => { committed = true; },
      });
    } catch (error) {
      if (!committed) {
        // 同一条连接上的读看得见没提交的裁定：中间若有人读到过「已裁定」，这一声让面板和列表都追回来。
        bus.publish({ type: "task.review", taskId: source.id });
        throw error;
      }
      console.error(`[navi] 已转成独立任务，读回或广播时出错 ${taskId}:`, error);
    }
    // 不等下一次扫描，当场催一下；没起成有退避重试（launch-request.ts）。
    void sweepLaunchRequests().catch((error) => console.error(`[navi] 转出的任务 ${taskId} 催起跑出错:`, error));

    const row = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0)!;
    const created = (await enrichTasks([row]))[0]!;
    await appendTaskTimeline(source.id,
      receiptLine(`你裁定把第 ${round.round} 轮里超出本任务边界的那几条意见转成独立任务` +
      `（${created.id}），已派出去开工。` +
      "这一轮不再要求本任务照它修复；审查报告与证据原样保留，审查结论本身不改写。" +
      (note ? `你写下的裁定要点已随任务带过去。` : "")));
    bus.publish({ type: "task.review", taskId: source.id });
    return created;
  } finally {
    releaseFreeWorkflowAction(source.id);
  }
}
