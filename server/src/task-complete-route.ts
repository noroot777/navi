import type { Hono } from "hono";
import { eq, isNull } from "drizzle-orm";
import { completionAdviceBlock } from "./advice/answer.js";
import { ADVISOR_ONLY_SUBMITS } from "./advice/store.js";
import { db } from "./db/index.js";
import { tasks } from "./db/schema.js";
import { receiptHands } from "./monitor-turn-ack.js";
import { NAVI_HEADERS, requestHeader } from "./request-headers.js";
import { confirmTaskComplete } from "./task-complete.js";
import { recordDeliverables } from "./task-deliverables.js";

// 完成确认(严格 done 协议,对称 /pause):agent 当且仅当确定任务目标已达成时
// 调用;settle 时消费这个标记才落 done,否则 exit 0 也按 failed 结算(exit 0
// 只证明进程正常退出,agent 报错后退出照样 exit 0 —— 假 done 会误推进队列)。
// 只接受 running 任务。**同时落库 + 置内存标记**:确认走 HTTP 打到监听进程,
// 而跑这个回合的未必是同一个进程(历史事故:僵尸实例在跑,确认落在监听进程的
// 内存里,结算那边什么都没看见,agent 明明确认了却记 failed)。落库那份是权威,
// settle 两边任一命中即算确认(见 orchestrator.settleTaskStatus)。
// **名下还挂着会被这次完成毁掉的哨兵时一律拒绝**(见 task-complete-monitors.ts)。
export function mountTaskCompleteRoute(api: Hono): void {
  api.post("/tasks/:id/complete", async (c) => {
    const taskId = c.req.param("id");
    type CompleteBody = { monitorAck?: boolean; monitorReceipt?: string; deliverables?: unknown };
    const completeBody = await c.req.json<CompleteBody>().catch(() => ({}) as CompleteBody);
    const r = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
    if (!r) return c.json({ error: "not found" }, 404);
    if (r.status !== "running") return c.json({ error: "只能在任务正在运行时确认完成", status: r.status }, 409);
    const completeToken = requestHeader(c, NAVI_HEADERS.turnToken);
    if (r.activeTurnToken && completeToken !== r.activeTurnToken) {
      return c.json({
        error: completeToken
          ? "完成确认来自已结束的回合，已拒绝写入当前会话"
          : "MCP 未携带当前回合身份（执行器可能过滤了 NAVI_TURN_TOKEN），完成确认已拒绝写入",
      }, 409);
    }
    const completeDirection = requestHeader(c, NAVI_HEADERS.directionToken);
    if (r.activeDirectionToken && completeDirection !== r.activeDirectionToken) {
      return c.json({ error: completeDirection
        ? "完成确认的方向身份已过期；请从最新用户消息的【当前方向身份】复制 directionToken 后重试 complete_task"
        : "MCP 未携带当前方向身份（请传当前消息附带的 directionToken），完成确认已拒绝写入" }, 409);
    }
    const where = [
      eq(tasks.status, "running"),
      r.activeTurnToken === null
        ? isNull(tasks.activeTurnToken)
        : eq(tasks.activeTurnToken, r.activeTurnToken),
      r.activeDirectionToken === null
        ? isNull(tasks.activeDirectionToken)
        : eq(tasks.activeDirectionToken, r.activeDirectionToken),
    ];
    const advice = await completionAdviceBlock(taskId);
    // 成品清单跟确认成不成无关：被拦下的这一次也先记着，再确认时不用重列。顾问那一轮不交活，不记。
    const unlisted = advice === ADVISOR_ONLY_SUBMITS ? null : await recordDeliverables(taskId, completeBody.deliverables, where);
    if (advice) return c.json({ error: advice }, 409);
    // ── 落确认走共用入口（task-complete.ts）──────────────────────────────────────
    // 身份校验留在这里（这一条通道独有的口径、独有的措辞），闸和落库那一段必须共用 ——
    // 补录那条旁路就是因为「只在这里问了一次」才走穿了整条不变量（第 1 轮审查 F1）。
    // 排在令牌校验**之后**：身份没对上的请求连「你名下有哪几个哨兵」都不该看见。
    const confirm = await confirmTaskComplete({
      taskId,
      where,
      staleError: "当前回合已经结束或已被引导，完成确认未写入",
      // 同 /pause:只交给带得回回执号的调用方;这一次带回来的回执号先确认。
      receipts: { token: r.activeTurnToken, hands: receiptHands(completeBody.monitorReceipt) },
      // 请求号:同一次调用早先领走过一批、答复没写出去就被停掉时,重试凭它交回同一份(request-receipts.ts)。
      ...(completeBody.monitorAck === true
        ? { handOver: { token: r.activeTurnToken, request: requestHeader(c, NAVI_HEADERS.requestId) } } : {}),
    });
    if (!confirm.ok) {
      const h = confirm.handed;
      return c.json({
        error: confirm.error,
        ...(h ? { monitorResults: h.text, monitorResultsHanded: h.count, monitorResultsReceipt: h.hand } : {}),
      }, 409);
    }
    // **`willSettleAs` 得跟结算真会落的那个一致**(第 2 轮审查 R2-2:这里回 done、实际落 paused,
    // agent 据此以为活干完了)。结算的优先级是「提问 > 检查点 > 完成」(settle-status.ts):手里
    // 还攥着一段续跑指令,这一轮就落 paused。系统为哨兵写的那段已经在闸放行时清掉了,所以能
    // 走到这里还剩下的,是 agent 自己 `pause_task` 写的那一段 —— 它比我们更知道它想干什么,
    // 不动它,只是别谎称这一轮会落 done。
    const after = (await db
      .select({
        resumePrompt: tasks.resumePrompt, question: tasks.question, followUpFrom: tasks.followUpFrom,
      })
      .from(tasks).where(eq(tasks.id, taskId))).at(0);
    // **续聊回合走的是另一条分支**(第 1 轮审查 N2):那一支里「本回合亲口确认」优先于一切 ——
    // 检查点被这一轮消费掉、任务直接落 done(settle-status.ts 的 `followUpFrom` 分支)。拿普通
    // 回合的「提问/检查点优先」去预告它,就会说「将暂停」而实际落 done。
    const done = { confirmed: true, willSettleAs: "done", ...(unlisted ? { note: unlisted } : {}) };
    if (after?.followUpFrom) return c.json(done);
    if (after?.question) {
      return c.json({
        confirmed: true,
        willSettleAs: "paused",
        note: "确认已记下,但你这一轮还留着一个待答复的提问,所以这一轮会落「已暂停」等答复;"
          + "答复回来会续跑同一条会话。" + (unlisted ?? ""),
      });
    }
    if (after?.resumePrompt) {
      return c.json({
        confirmed: true,
        willSettleAs: "paused",
        note: "确认已记下,但你这一轮还留着一段续跑指令(pause_task),结算把检查点排在完成之前,"
          + "所以这一轮会落「已暂停」。真要收工就别再留检查点。" + (unlisted ?? ""),
      });
    }
    // 续聊回合(followUpFrom 非空)确认完成 = 把任务推进到 done;正常回合就是 done。
    return c.json(done);
  });
}
