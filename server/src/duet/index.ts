import { normalizeDuetConfig } from "@navi/shared/duet";
import { eq } from "drizzle-orm";
import type { DuetConfig, DuetConsensusBy, GateAction, TaskStatus } from "@navi/shared";
import { db } from "../db/index.js";
import { tasks, projects, sessions } from "../db/schema.js";
import { bus } from "../bus.js";
import { setTaskStatus } from "../status.js";
import { isCanceling, takeStopped, CanceledRun, claimOwnTurnWhenReady as claimOwnTurn, reclaimTurn, releaseTurn } from "../runs.js";
import type { TurnIdentity } from "../runs.js";
import { isAcceptingTask } from "../acceptance-lock.js";
import { reopenAcceptedStage } from "../task-stage.js";
import { taskWorkspace } from "../task-workspace.js";
import { resolveExecutorWithProfile } from "../executors/index.js";
import type { AgentExecutor } from "../executors/types.js";
import * as P from "./prompts.js";
import { noteResumeHold, pendingGateNote, settleGateNote } from "./pending-note.js";
import { waitForGate } from "./gates.js";
import { lastOpenedGateVersion, nextGateVersion } from "./gate-version.js";
import { gateUserMessage } from "./user-message.js";
import { canSettleDuet as canSettle, duetConsensusBy as consensusBy, isDuetConsensus as isConsensus } from "./settlement.js";
import { recordGateEvent, recordUserTurn } from "./timeline.js";
import type { TurnLaunch } from "./launch.js";
import { dropUnfinished, lastPlanRound, lastRound, lastSaid, lastUserNote, markRun, readRecord, resumePoint, type DuetRecord, type Voice } from "./record.js";
import { genDuetTitle } from "./title.js";
import { runTurn, type Turn } from "./turn.js";
import { dispatchRejection, executorOwnerScope, noteExecutorDowngrade } from "../auth/dispatch-gate.js";
import { acknowledgeTaskStart } from "../task-start-receipt.js";
import { oweHeldStart } from "../dispatch-hold-owed.js";
import { freezeFacts, startGuard, type StartOrigin } from "../turn-freeze.js";

// duet 的所有权与 single 共用 runs.ts 那把单飞锁。这里原来是个模块内的 `running`
// Set:调用方看不见它,于是 /run、/fire、/retry、scheduler 都能声称「已启动」而第二次
// 调用在函数入口静默返回(审查实测:双并发 retry 双双 202);验收锁也挡不住 duet,验收
// 正在合并/清理 worktree 时 loadBase/taskWorkspace 还能与它并发跑。
//   turnHeld  = 入口在最后一个 await 之后已原子占位(并已镜像检查过验收锁),这里接管;
//   自己占    = 占不到 → 确有回合在跑;占到后再镜像检查验收锁,撞上就退位。
// 返回**取得的那把锁的身份**:null = 一步都没跑,调用方据此回 409 / 不消费调度班次。
// 身份要一路带到 finally 的释放点 —— 按任务 id 还锁会撤掉人工放开之后那一轮的互斥
// (本轮审查 F1,理由在 turn-lock.ts 的 `endOwnTurn`)。
// `automatic` = 没有人点、系统自己接着谈的(开机补谈收下的意见):占到锁之后再认一次停没停、按没按住。
export async function acquireDuetTurn(taskId: string, turnHeld?: TurnIdentity | null, automatic = false): Promise<TurnIdentity | null> {
  const turn = turnHeld ? reclaimTurn(taskId, turnHeld, "duet") : await claimOwnTurn(taskId, "duet");
  if (!turn) return null;
  try {
    const task = (await db.select({ archived: tasks.archived }).from(tasks).where(eq(tasks.id, taskId))).at(0);
    if (task?.archived || (automatic && await noteResumeHold(taskId)) || isAcceptingTask(taskId)) {
      releaseTurn(taskId, turn);
      return null;
    }
    return turn;
  } catch (error) {
    releaseTurn(taskId, turn);
    throw error;
  }
}

async function setStatus(taskId: string, status: TaskStatus, opts?: { completion?: boolean }) {
  await setTaskStatus(taskId, status, opts);
}

/** 这一场到此为止：谈完了，或者被取消、打回。再起就是新的一场，不从这儿接（record.ts）。 */
async function closeRun(taskId: string, status: "done" | "canceled") {
  await setStatus(taskId, status, status === "done" ? { completion: true } : undefined);
  markRun(taskId, "end");
}

// A turn is unusable if the CLI errored, exited non-zero, or (for voices)
// produced no content — the duet must stop, not proceed on a missing reply.
const failed = (t: Turn) => t.exit !== 0 || !!t.error;
const HARD_CAP = 50; // absolute safety cap, even when maxRounds is "不设限"

// Mutable duet state threaded through the pipeline so fresh-start and resume
// share one rebuttal loop and consensus gate.
interface Ctx {
  taskId: string;
  cfg: DuetConfig;
  /** 这一场按谁的身份跑(§八);见 runTurn 的同名必填参数。 */
  runOwner: string | null;
  exA: AgentExecutor;
  exB: AgentExecutor;
  cwd: string;
  cap: number;
  A: { rowId: string; cliId: string };
  B: { rowId: string; cliId: string };
  round: number;
  lastA: string;
  lastB: string;
  raisedA: boolean;
  raisedB: boolean;
  agreesA: boolean;
  agreesB: boolean;
  conclusionA?: string;
  conclusionB?: string;
  // 最近一次合稿(synthesis)对应的发言轮次;null=还没合过稿。方案是否过时的判据:
  // planRound < 最后一个 A/B 发言轮(ctx.round)。
  planRound: number | null;
  // 用户最近一次 gate 介入(inject/提问)的原文。合稿由 A 的会话执行,定向提问 B 时
  // A 没见过问题原文,只看 B 的回答会不知所云 —— 合稿 prompt 把它一并附上。
  lastUserNote?: { text: string; target?: "A" | "B" };
  // 没人点、系统自己起的那一次:第一次发言真起来之前准不准起、起来那一刻补哪几笔。起来之后就摘掉。
  start?: Pick<TurnLaunch, "hold" | "begun">;
}

function applyTurn(ctx: Ctx, sp: "A" | "B", t: Turn) {
  // rowId 也要跟着走:这一轮可能**另开了一条会话行**(换人接手时 runTurn 不会把旧行
  // 改写成新人的)。不更新的话下一轮又拿着旧行去比,每一轮都新开一条。
  if (sp === "A") {
    ctx.A.rowId = t.rowId; ctx.A.cliId = t.cliId; ctx.lastA = t.text; ctx.raisedA = t.raised; ctx.agreesA = t.agrees; ctx.conclusionA = t.conclusion;
  } else {
    ctx.B.rowId = t.rowId; ctx.B.cliId = t.cliId; ctx.lastB = t.text; ctx.raisedB = t.raised; ctx.agreesB = t.agrees; ctx.conclusionB = t.conclusion;
  }
}

/** 这一次起跑带的那几笔；`delivered` = 这一轮带着人说的话，讨论者收下了才算谈过。 */
function launchOf(ctx: Ctx, delivered?: TurnLaunch["delivered"]): TurnLaunch | undefined {
  const start = ctx.start;
  if (!start && !delivered) return undefined;
  return {
    hold: start?.hold,
    begun: async () => {
      ctx.start = undefined;
      await start?.begun?.();
    },
    delivered,
  };
}

/** 让某一方说一轮，接着他自己那条会话。 */
function speak(ctx: Ctx, speaker: Voice, round: number, prompt: string, more: { ask?: boolean; launch?: TurnLaunch } = {}): Promise<Turn> {
  const [me, executor] = speaker === "A" ? [ctx.A, ctx.exA] : [ctx.B, ctx.exB];
  // 提问=澄清,不该打回已达成的收敛/结论(继承既有状态);注入=回炉重议,允许双方改判(不继承)。
  const inherit = speaker === "A"
    ? { raised: ctx.raisedA, agrees: ctx.agreesA, conclusion: ctx.conclusionA }
    : { raised: ctx.raisedB, agrees: ctx.agreesB, conclusion: ctx.conclusionB };
  return runTurn({
    taskId: ctx.taskId, role: speaker === "A" ? "voiceA" : "voiceB", speaker, round, executor, runOwner: ctx.runOwner,
    prompt, cwd: ctx.cwd, rowId: me.rowId || undefined, resumeCliId: me.cliId || undefined,
    inherit: more.ask ? inherit : undefined, launch: more.launch ?? launchOf(ctx),
  });
}

/** 从讨论记录和会话行认出两位此刻的状态。没说完的那几轮不算数；上一场的会话不接。 */
async function ctxFromRecord(taskId: string, base: Awaited<ReturnType<typeof loadBase>>, { rows, since }: DuetRecord): Promise<Ctx> {
  const own = (await db.select().from(sessions).where(eq(sessions.taskId, taskId)))
    .filter((session) => !since || session.startedAt >= since)
    .sort((x, y) => y.startedAt.localeCompare(x.startedAt));
  const seat = (role: string) => {
    const session = own.find((row) => row.role === role);
    return { rowId: session?.id ?? "", cliId: session?.cliSessionId ?? "" };
  };
  const ra = lastSaid(rows, "A");
  const rb = lastSaid(rows, "B");
  return {
    ...blankCtx(taskId, base), A: seat("voiceA"), B: seat("voiceB"), round: lastRound(rows),
    lastA: ra?.text ?? "", lastB: rb?.text ?? "",
    raisedA: ra?.raised ?? false, raisedB: rb?.raised ?? false,
    agreesA: ra?.agrees ?? false, agreesB: rb?.agrees ?? false,
    conclusionA: ra?.conclusion, conclusionB: rb?.conclusion,
    planRound: lastPlanRound(rows), lastUserNote: lastUserNote(rows),
  };
}

function blankCtx(taskId: string, { cfg, exA, exB, cwd, cap, runOwner }: Awaited<ReturnType<typeof loadBase>>): Ctx {
  return {
    taskId, cfg, exA, exB, cwd, cap, runOwner, A: { rowId: "", cliId: "" }, B: { rowId: "", cliId: "" }, round: 1,
    lastA: "", lastB: "", raisedA: false, raisedB: false, agreesA: false, agreesB: false, planRound: null,
  };
}

/**
 * 没人点的起跑（定时、队列、分组继续、接着跑、智能体调 run_task）：第一次发言起来之前按持久事实再认一次停没停，
 * 查多少照来源定（turn-freeze.ts startGuard）；「名下全部停下」拦下的记一笔欠账。人点的不查。
 */
function startOf(taskId: string, origin: StartOrigin): Ctx["start"] {
  const guard = startGuard(origin);
  if (!guard) return undefined;
  return {
    hold: async () => {
      const freeze = await freezeFacts(taskId, guard);
      if (freeze?.source === "dispatch-hold") await oweHeldStart(taskId, freeze.byTaskId);
      return freeze?.settle ?? null;
    },
  };
}

// 收敛后的合稿轮:resume 讨论者 A 的会话(整场上下文都在),把讨论成果整理成一份
// 共同方案文档,作为 /duet 的正式产出——gate 上两行 140 字的结论只够扫一眼,拍板
// 与交接执行需要的是全文。inject/提问回炉后方案会过时,进 gate 前按 planRound
// 判据重新合稿。失败降级:讨论本身已收敛,合稿失败不该把整场打成 failed——
// transcript 里已留错误行(时间线可见),照常走 gate/done。
async function synthesizePlan(ctx: Ctx): Promise<void> {
  if (ctx.planRound != null && ctx.planRound >= ctx.round) return; // 方案没过时
  const stop: P.SynthesizeStop = isConsensus(ctx)
    ? "consensus"
    : canSettle(ctx)
      ? "agreedToStop"
      : ctx.round >= ctx.cap
        ? "roundCap"
        : "midway";
  try {
    const t = await runTurn({
      taskId: ctx.taskId, role: "voiceA", speaker: "synthesis", round: ctx.round,
      executor: ctx.exA, runOwner: ctx.runOwner,
      // 停止原因要如实告知合稿者并落盘:双方举手但结论不同 ≠ 轮数耗尽;
      // 回炉后刚更新一轮、还没到轮数上限也没重新收敛 = midway(先开门给用户看)。
      prompt: P.synthesize({ stop, opponentLatest: ctx.lastB, userNote: ctx.lastUserNote }),
      extra: { stop },
      cwd: ctx.cwd,
      rowId: ctx.A.rowId || undefined, resumeCliId: ctx.A.cliId || undefined,
      launch: launchOf(ctx),
    });
    ctx.A = { rowId: t.rowId, cliId: t.cliId };
    if (!failed(t)) ctx.planRound = ctx.round;
  } catch (err) {
    if (err instanceof CanceledRun || isCanceling(ctx.taskId)) throw err; // 被停的照停的结算
    /* 合稿失败降级:错误行已落 transcript,不拦收敛 */
  }
}

async function loadBase(taskId: string, actingUserId?: string | null) {
  const task = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!task || !task.duet) throw new Error("duet config missing");
  const storedCfg = normalizeDuetConfig(JSON.parse(task.duet));
  const origin = task.originTaskId
    ? (await db.select().from(tasks).where(eq(tasks.id, task.originTaskId))).at(0)
    : null;
  // Derived duets carry their source-aware brief in task.body. Directly-created
  // duets preserve the legacy cfg.topic semantics even if an API caller also
  // happened to provide a body.
  const derivedBody = origin ? task.body.trim() : "";
  const cfg = derivedBody ? { ...storedCfg, topic: derivedBody } : storedCfg;
  const project = (await db.select().from(projects).where(eq(projects.id, task.projectId))).at(0);
  if (!project) throw new Error("project not found");
  // 每个讨论者各自的模型/强度；没设才退回任务级（派生讨论会带着来源任务的设置）。
  // **按「这一次是谁点的」收窄**(§八,与 task-run.ts / orchestrator.ts 逐字同一条口径):
  // 共享项目里 B 手点跑 A 的讨论,烧的是 B 自己的 key,于是也按 B 的执行器解析、解析
  // 不到就降级到 B 的默认(第 5 轮审查 P1)。后端触发那几路(调度班次、内部交棒)不传
  // actingUserId,退回任务归属人 —— 与单人任务同一条规则。
  // 收窄本身还兼着第 3 轮的那道:duet 配置里可能留着转多人之前的外人 id,不收窄的话
  // 解析器照单全收,讨论真的跑在别人的 profile 上、烧别人的 relay。
  const runOwner = actingUserId ?? task.ownerUserId;
  const owner = await executorOwnerScope(runOwner);
  // 派发闸(§八「宿主机 CLI 订阅彻底抹去」):没挂供应商、或 CLI 没接 relay 的执行器
  // 一律不许起跑。单人任务在 task-run.ts 过这道闸,duet 从来没过 —— 同一个执行器
  // 换讨论这条路就能绕过去(第 5 轮审查 P1)。两位讨论者各判各的,谁不合格谁报名。
  for (const voice of [
    { who: "讨论者 A", type: cfg.voiceA, executorId: cfg.voiceAExecutorId },
    { who: "讨论者 B", type: cfg.voiceB, executorId: cfg.voiceBExecutorId },
  ]) {
    const blocked = await dispatchRejection({ agentType: voice.type, executorId: voice.executorId, ...owner });
    if (blocked) throw new Error(`${voice.who}：${blocked}`);
  }
  const a = await resolveExecutorWithProfile({
    executorId: cfg.voiceAExecutorId,
    type: cfg.voiceA,
    model: cfg.voiceAModel || task.model,
    reasoningEffort: cfg.voiceAReasoningEffort || task.reasoningEffort,
    ...owner,
  });
  const b = await resolveExecutorWithProfile({
    executorId: cfg.voiceBExecutorId,
    type: cfg.voiceB,
    model: cfg.voiceBModel || task.model,
    reasoningEffort: cfg.voiceBReasoningEffort || task.reasoningEffort,
    ...owner,
  });
  // 跨人降级要事后可查(§八「不静默替换」),与单人任务同一条:弹窗那一半在前端,
  // 这里补时间线那一半。两位讨论者各记各的。
  if (a.downgradedFrom) await noteExecutorDowngrade(taskId, a.downgradedFrom, a.executor.label);
  if (b.downgradedFrom) await noteExecutorDowngrade(taskId, b.downgradedFrom, b.executor.label);
  const exA = a.executor;
  const exB = b.executor;
  // Discussion only reads, but still honors the task's worktree/base so a
  // source-derived duet sees the source task's branch. Repo-less projects keep
  // the existing scratch fallback through taskWorkspace.
  const cwd = (await taskWorkspace(task, project.repoPath)).path;
  const cap = Math.min(cfg.maxRounds ?? HARD_CAP, HARD_CAP);
  return { task, cfg, exA, exB, cwd, cap, runOwner };
}

// 盲态开场,双方各说各的。两位都收场了才往外抛:先抛的那一位会清掉停止标记、放掉回合锁,还没起跑的另一位就会照样起来。
async function openDiscussion(ctx: Ctx, voices: Voice[]): Promise<boolean> {
  const opening = await Promise.allSettled(voices.map((speaker) => speak(ctx, speaker, 1, P.opening(ctx.cfg.topic, ctx.cwd))));
  const turns = opening.map((turn) => { if (turn.status === "rejected") throw turn.reason; return turn.value; });
  if (turns.some(failed)) { await setStatus(ctx.taskId, "failed"); return false; }
  turns.forEach((turn, at) => applyTurn(ctx, voices[at]!, turn));
  return true;
}

type RunOptions = {
  turnHeld?: TurnIdentity | null;
  actingUserId?: string | null;
  /** 这一次起跑是谁要的(turn-freeze.ts);缺省 = 人点的。 */
  origin?: StartOrigin;
};

// Full /duet pipeline: blind opening (parallel) → serial rebuttal rounds
// (A-first) → optional consensus gate G1 → conclusion.
export async function runDuet(taskId: string, opts: RunOptions = {}): Promise<boolean> {
  const turn = await acquireDuetTurn(taskId, opts.turnHeld);
  if (!turn) return false;
  try {
    const base = await loadBase(taskId, opts.actingUserId);
    markRun(taskId, "start");
    await setStatus(taskId, "running");
    // 与 single 的 fresh run 对齐:已验收任务被重跑(Cron 到点 / fire),旧「已验收」
    // 牌子当场摘掉——新一版讨论不能躲在旧牌子下继续。
    await reopenAcceptedStage(taskId);

    // Title the task from its topic (concurrent, non-blocking) like a single task.
    if (base.task.autoTitle) void genDuetTitle(taskId, base.cfg.topic, base.exA, base.cwd, base.runOwner);

    const ctx: Ctx = { ...blankCtx(taskId, base), start: startOf(taskId, opts.origin ?? "user") };
    if (!(await openDiscussion(ctx, ["A", "B"])) || !(await runRebuttalLoop(ctx))) return true;
    await finishDiscussion(ctx);
  } catch (err) {
    await failDuet(taskId, err);
  } finally {
    // 这一轮已经给出结论(成败都落进了任务状态),对调用方就是「真的启动过」—— 把那张
    // 启动回执补上。它平时由 `trackRun` 发,而 duet 在一个进程都没起就被闸拦下时压根走不到
    // 那里,于是 `seatThenStart` 回 409「任务未通过启动检查,尚未启动,请稍后重试」:两头都
    // 不对,而且重试多少次都是同一句。「一步都没跑」那一种在上面 `if (!turn) return false`
    // 就分走了,走到这儿的每条出路都已经结算过。
    acknowledgeTaskStart(taskId);
    releaseTurn(taskId, turn);
  }
  return true; // 取得所有权并跑完了(成败已落进任务状态),对调用方就是「真的启动过」
}

/**
 * 从停下处接着谈:失败后重试、暂停后继续、分组继续、队列轮到它,都走这一个。谈到哪了从讨论记录里认(record.ts),
 * 说完的不重说:只补没说完的那几句(接着各自那条会话,上下文都在),人说过还没谈的那句照样补上,再按正常的先后往下走。
 * 没有停下处可接(没谈过,或上一场已经收口)就新开一场。
 */
export async function resumeDuet(taskId: string, opts: RunOptions = {}): Promise<boolean> {
  const turn = await acquireDuetTurn(taskId, opts.turnHeld);
  if (!turn) return false;
  // 交棒给 runDuet 时由它释放:两边都释放会把**下一次**运行占的锁误删。
  let handedOff = false;
  try {
    const before = readRecord(taskId);
    const owed = await pendingGateNote(taskId);
    const spoken = before.rows.findLast((row) => !row.type && ["A", "B", "impl", "review"].includes(row.speaker ?? ""));
    if (before.ended || (before.seemsEnded && !owed) || !spoken) {
      handedOff = true;
      return await runDuet(taskId, { ...opts, turnHeld: turn });
    }
    if (spoken.speaker !== "A" && spoken.speaker !== "B") {
      // A retired code-writing turn failed. The discussion itself is already a
      // valid /duet result, so retrying the historical task now settles it there.
      await closeRun(taskId, "done");
      return true;
    }

    const base = await loadBase(taskId, opts.actingUserId);
    const round = lastRound(before.rows);
    dropUnfinished(taskId, !owed); // 欠着人说的那句时,重来要重来的是它,不去猜上一轮发言说没说完
    const record = readRecord(taskId);
    const { unopened, note, missing, closing } = resumePoint(record.rows, round);
    const ctx: Ctx = { ...await ctxFromRecord(taskId, base, record), round, start: startOf(taskId, opts.origin ?? "user") };
    await setStatus(taskId, "running");

    const redo = async (speaker: Voice, prompt: string, ask = false) => {
      const redone = await speak(ctx, speaker, round, prompt, { ask });
      if (failed(redone)) { await setStatus(taskId, "failed"); return false; }
      applyTurn(ctx, speaker, redone);
      return true;
    };
    if (unopened.length && !(await openDiscussion(ctx, unopened))) return true;
    if (note) {
      const prompt = note.kind === "inject" ? P.injectFeedback(note.text, round) : P.question(note.text, round);
      for (const speaker of missing) if (!(await redo(speaker, prompt, note.kind === "ask"))) return true;
    } else if (round > 1 && missing.includes("A")) {
      ctx.round = round - 1; // 这一轮一句都没说成:整轮交给下面的循环重来
    } else if (round > 1 && missing.length && !owed && !canSettle(ctx)) {
      if (!(await redo("B", P.evolve(ctx.lastA, round)))) return true;
    }
    // 人说的那句还欠着:先谈它(finishDiscussion 一进去就补),不再接着互相反驳。
    if (!owed && !closing && !(await runRebuttalLoop(ctx))) return true;
    await finishDiscussion(ctx);
  } catch (err) {
    await failDuet(taskId, err);
  } finally {
    acknowledgeTaskStart(taskId); // 理由同 runDuet
    if (!handedOff) releaseTurn(taskId, turn);
  }
  return true;
}

/**
 * 没走到头的收场。被停的照停的那一下落位:暂停 → paused(排在原位,继续时从这儿接着谈),取消 → canceled(这一场到此为止)。
 * 状态要在放掉回合锁之前落定:晚到的这一笔会盖掉紧接着「继续」起来的那一轮。
 */
async function failDuet(taskId: string, err: unknown): Promise<void> {
  const stopped = takeStopped(taskId);
  try {
    if (stopped === "paused") return await setStatus(taskId, "paused");
    if (stopped || err instanceof CanceledRun) return await closeRun(taskId, "canceled");
    bus.publish({
      type: "agent.event", taskId, sessionId: "", role: "voiceA",
      event: { kind: "error", message: String(err instanceof Error ? err.message : err) },
    });
    await setStatus(taskId, "failed");
  } catch (error) {
    console.error(`[navi] 讨论 ${taskId} 的收场状态没落进库:`, error);
  }
}

// Resume a duet that is parked at a gate but whose in-memory gate was lost (the
// server restarted). Rebuilds state from the persisted transcript + sessions and
// applies the human's gate action, so the gate keeps working across restarts.
export async function resumeAtGate(
  taskId: string,
  action: GateAction,
  opts: { turnHeld?: TurnIdentity | null; actingUserId?: string | null; automatic?: boolean } = {},
): Promise<boolean> {
  // 占不到 = 确有回合在跑(活着的 duet 停在闸口时也占着这把锁,那种情况 resolveGate
  // 已经就地处理了,根本走不到这儿)。
  const turn = await acquireDuetTurn(taskId, opts.turnHeld, opts.automatic);
  if (!turn) return false;
  let began = !opts.automatic;
  try {
    const base = await loadBase(taskId, opts.actingUserId);
    // 读不了记录往外抛（这一轮记失败、报出原因），不从第一轮失忆地续谈（record.ts）。
    const ctx = await ctxFromRecord(taskId, base, readRecord(taskId));
    // 关门那一行带上被关的那扇门的版本,和开门行配成一对(重启后内存里的门没了,版本取最近一次发出去的号)。
    let closing = 0;
    try { closing = await lastOpenedGateVersion(taskId); } catch { /* 读不了就不带版本,跟老记录一样 */ }
    const reopen = async () => {
      recordGateEvent({ type: "duet.gate", taskId, gate: "G1", open: false, ...(closing ? { version: closing } : {}) });
      await setStatus(taskId, "running");
    };
    // 人点的当场就进「在跑」(停止按钮认它);系统自己接着谈的等 CLI 真起来才动:起跑前被停下、按住时,门、状态、
    // 意见全在原处,没有东西要往回改。
    if (opts.automatic) ctx.start = { hold: async () => await noteResumeHold(taskId) ? "paused" : null, begun: () => { began = true; return reopen(); } };
    else await reopen();

    if (action.kind === "reject" || action.kind === "approve") await settleGateNote(taskId);
    if (action.kind === "reject") { await closeRun(taskId, "canceled"); return true; }
    if (action.kind === "approve") { await closeRun(taskId, "done"); return true; }
    await reDiscuss(ctx, action.kind, action.text, action.kind === "ask" ? action.target : undefined, action.attachments);
    await finishDiscussion(ctx);
  } catch (err) {
    if (!began && err instanceof CanceledRun) { takeStopped(taskId); return false; } // 起跑前撤回:什么都没动过
    await failDuet(taskId, err);
  } finally {
    // 这一轮已经给出结论(成败都落进了任务状态),对调用方就是「真的启动过」—— 把那张
    // 启动回执补上。它平时由 `trackRun` 发,而 duet 在一个进程都没起就被闸拦下时压根走不到
    // 那里,于是 `seatThenStart` 回 409「任务未通过启动检查,尚未启动,请稍后重试」:两头都
    // 不对,而且重试多少次都是同一句。「一步都没跑」那一种在上面 `if (!turn) return false`
    // 就分走了,走到这儿的每条出路都已经结算过。
    acknowledgeTaskStart(taskId);
    releaseTurn(taskId, turn);
  }
  return true;
}

// Serial rebuttal rounds (A-first). Returns false (and sets status=failed) if a
// turn is unusable; true when the loop ends normally (convergence or cap).
async function runRebuttalLoop(ctx: Ctx): Promise<boolean> {
  const { taskId } = ctx;
  while (!canSettle(ctx) && ctx.round < ctx.cap) {
    ctx.round++;
    const at = await speak(ctx, "A", ctx.round, P.evolve(ctx.lastB, ctx.round));
    if (failed(at)) { await setStatus(taskId, "failed"); return false; }
    applyTurn(ctx, "A", at);
    if (canSettle(ctx)) break;
    const bt = await speak(ctx, "B", ctx.round, P.evolve(ctx.lastA, ctx.round));
    if (failed(bt)) { await setStatus(taskId, "failed"); return false; }
    applyTurn(ctx, "B", bt);
  }
  return true;
}

// Human feedback/question → both voices reconsider (used inside the gate loop and
// when resuming a gate after a restart). `target` (ask only) directs the question
// at a single voice: only that side runs, the other keeps its state untouched
// (so a directed clarification can't knock the opponent off an already-raised
// hand). inject always re-runs BOTH — 回炉 means both reconsider.
async function reDiscuss(ctx: Ctx, kind: "inject" | "ask", text: string, target?: "A" | "B", attachments?: string[]) {
  ctx.round++;
  const tgt = kind === "ask" ? target : undefined; // inject ignores target
  // 附件(截图/文件)跟着人的这句话走:时间线上的气泡和讨论者拿到的 prompt 都带上它们,
  // 讨论者按路径自己 Read。成稿单点在 gateUserMessage。
  const message = gateUserMessage(text, attachments);
  const note = await pendingGateNote(ctx.taskId);
  // 人的这句话跟第一位的发言一起落:讨论者确认收下了才写进记录、才算了结。起跑前被停下、被按住,没起来,或者被拒收,
  // 它还欠着,下一次接着谈(pending-note.ts)。排在发言开始那一行之前,时间线上仍是先看到人的话。
  const round = ctx.round;
  let told = false;
  const delivered = async () => {
    if (told) return;
    recordUserTurn(ctx.taskId, round, message, kind, tgt, note?.id);
    told = true;
    // 记录里那一行就是凭据,这一笔没写成不影响结论,也不该连累这一轮。
    if (note) await settleGateNote(ctx.taskId, note.id).catch((error) => console.warn(`[navi] 讨论 ${ctx.taskId} 谈过的那句没清掉:`, error));
  };
  const launch = launchOf(ctx, delivered);
  const prompt = kind === "inject" ? P.injectFeedback(message, ctx.round) : P.question(message, ctx.round);
  // 回炉轮跟正常轮一样要有失败检查:失败的回合文本是空的/错的,吞下去会让任务
  // 带着垃圾状态继续合稿、重开 gate,甚至被批准完成。抛出去由外层 failDuet 落
  // failed(错误行已在 transcript,用户可重试)。
  if (tgt !== "B") {
    const at = await speak(ctx, "A", round, prompt, { ask: kind === "ask", launch });
    if (failed(at)) throw new Error(`讨论者 A 在回炉轮失败${at.error ? `：${at.error}` : ""}`);
    applyTurn(ctx, "A", at);
    await delivered(); // 答出来了就是收到了,哪怕回执一直没落定
  }
  if (tgt !== "A") {
    const bt = await speak(ctx, "B", round, prompt, { ask: kind === "ask", launch: tgt === "B" ? launch : undefined });
    if (failed(bt)) throw new Error(`讨论者 B 在回炉轮失败${bt.error ? `：${bt.error}` : ""}`);
    applyTurn(ctx, "B", bt);
    await delivered();
  }
  ctx.lastUserNote = { text: message, target: tgt };
}

// /duet is discussion-only: after convergence a synthesis turn writes the joint
// plan, and that document is the output.
// 收敛门(G1)开 → 让人读方案后放行(=结束)/打回(=取消)/注入·提问(=再讨论)；关 → 直接 done。
async function finishDiscussion(ctx: Ctx): Promise<void> {
  const { taskId, cfg } = ctx;
  // 收下了却没谈成的那句（那一轮在写进记录之前就断了）：这一次收尾前先补上（pending-note.ts）。
  const owed = await pendingGateNote(taskId);
  if (owed) await reDiscuss(ctx, owed.action.kind, owed.action.text, owed.action.kind === "ask" ? owed.action.target : undefined, owed.action.attachments);
  await synthesizePlan(ctx); // 先合稿再开门:gate 上用户拍板的依据就是这份方案
  if (cfg.gateG1 === "on") {
    const approved = await runGate(taskId, async (k, t, target, files) => {
      await reDiscuss(ctx, k, t, target, files);
      await synthesizePlan(ctx); // 回炉/澄清后方案已过时,重新合稿再开门
    }, () => ({
      consensus: isConsensus(ctx),
      consensusBy: consensusBy(ctx),
      conclusionA: ctx.conclusionA ?? null,
      conclusionB: ctx.conclusionB ?? null,
    }));
    if (!approved) return await closeRun(taskId, "canceled");
  }
  await closeRun(taskId, "done"); // 讨论结束,共同方案(合稿)即是产出
}

// Open a HITL gate and act on the human's decision; loops on inject/ask. The
// optional getInfo() supplies the current consensus + both conclusions so the
// gate UI can show "已达成共识" vs "分歧待裁决" (re-evaluated each loop in case a
// re-discussion changed things).
async function runGate(
  taskId: string,
  reAction: (kind: "inject" | "ask", text: string, target?: "A" | "B", attachments?: string[]) => Promise<void>,
  getInfo?: () => { consensus: boolean; consensusBy?: DuetConsensusBy; conclusionA: string | null; conclusionB: string | null },
): Promise<boolean> {
  while (true) {
    // 每开一次门领一个新版本(理由见 gate-version.ts),在库里落定了才往下开:领不到就抛出去由外层 failDuet
    // 落成失败,这扇门不开、卡片不推,状态也还没写成 awaiting_review(那样重启补救会拿上一扇门的号放行)。
    // 这扇门摆给人看的方案跟号一起落库:飞书卡片按号去取正文,不从 transcript 里「最近一次开门」借。
    const info = getInfo?.();
    const version = await nextGateVersion(taskId, info ?? null);
    await setStatus(taskId, "awaiting_review");
    // 先登记门、再记开门事件:收到开门事件的那一侧(界面、飞书)马上就可能来点,这时门必须已经在等了。
    const decision = waitForGate(taskId, version);
    acknowledgeTaskStart(taskId); // 接着谈可能一个 CLI 都不起、直接停在门上:走到门就是启动成了,别让起它的人干等到裁决
    recordGateEvent({
      type: "duet.gate", taskId, gate: "G1", open: true, version,
      consensus: info?.consensus, consensusBy: info?.consensusBy, conclusionA: info?.conclusionA, conclusionB: info?.conclusionB,
    });
    const action = await decision;
    recordGateEvent({ type: "duet.gate", taskId, gate: "G1", open: false, version });
    if (action.kind === "approve") {
      await setStatus(taskId, "running");
      return true;
    }
    if (action.kind === "reject") return false;
    await setStatus(taskId, "running");
    await reAction(action.kind, action.text, action.kind === "ask" ? action.target : undefined, action.attachments);
  }
}
