import { normalizeDuetConfig } from "@navi/shared/duet";
import { eq } from "drizzle-orm";
import type { DuetConfig, DuetConsensusBy, GateAction, TaskStatus } from "@navi/shared";
import { db } from "../db/index.js";
import { tasks, projects, sessions } from "../db/schema.js";
import { setTaskStatus } from "../status.js";
import { isCanceling, takeStopped, CanceledRun, releaseTurn } from "../runs.js";
import type { TurnIdentity } from "../runs.js";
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
import { refuseIfStopped, type TurnLaunch } from "./launch.js";
import {
  currentRun, dropUnfinished, freshRun, hasStopPoint, lastPlanRound, lastRound, lastSaid, lastSpoken, lastUserNote, readRecord, resumePoint,
  settledRows, type DuetRecord, type Voice,
} from "./record.js";
import { acquireDuetTurn, before, cancelRun, completeRun, enterRun, failDuet, holdOf, openGate, type Before } from "./run-state.js";
import { genDuetTitle } from "./title.js";
import { runTurn, type Turn } from "./turn.js";
import { dispatchRejection, executorOwnerScope, noteExecutorDowngrade } from "../auth/dispatch-gate.js";
import { acknowledgeTaskStart } from "../task-start-receipt.js";
import type { StartOrigin } from "../turn-freeze.js";

export { acquireDuetTurn } from "./run-state.js";

async function setStatus(taskId: string, status: TaskStatus) {
  await setTaskStatus(taskId, status);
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
  // 这一次起跑还没真的开工：准不准开工，开工那一刻补哪几笔。第一个 CLI 起来、或者走到门上，就算开工，随即摘掉。
  start?: { hold?: TurnLaunch["hold"]; begun: () => void | Promise<void> };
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
      await start?.begun();
    },
    delivered,
  };
}

/** 不起 CLI 就往下走的那几步（开门、收口）之前，跟起 CLI 之前问的是同一句：停了没有、准不准开工。 */
async function stillAllowed({ taskId, start }: Ctx): Promise<void> {
  refuseIfStopped(taskId, await start?.hold?.() ?? null);
}

/** 让某一方说一轮，接着他自己那条会话。 */
function speak(ctx: Ctx, speaker: Voice, round: number, prompt: string, more: { ask?: boolean; launch?: TurnLaunch; extra?: { forNote: true } } = {}): Promise<Turn> {
  const [me, executor] = speaker === "A" ? [ctx.A, ctx.exA] : [ctx.B, ctx.exB];
  // 提问=澄清,不该打回已达成的收敛/结论(继承既有状态);注入=回炉重议,允许双方改判(不继承)。
  const inherit = speaker === "A"
    ? { raised: ctx.raisedA, agrees: ctx.agreesA, conclusion: ctx.conclusionA }
    : { raised: ctx.raisedB, agrees: ctx.agreesB, conclusion: ctx.conclusionB };
  return runTurn({
    taskId: ctx.taskId, role: speaker === "A" ? "voiceA" : "voiceB", speaker, round, executor, runOwner: ctx.runOwner,
    prompt, cwd: ctx.cwd, rowId: me.rowId || undefined, resumeCliId: me.cliId || undefined,
    inherit: more.ask ? inherit : undefined, launch: more.launch ?? launchOf(ctx), extra: more.extra,
  });
}

/** 从讨论记录和会话行认出两位此刻的状态。没说完的那几轮不算数；上一场的会话不接。 */
async function ctxFromRecord(taskId: string, base: Awaited<ReturnType<typeof loadBase>>, { rows, since }: Pick<DuetRecord, "rows" | "since">): Promise<Ctx> {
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
  let untouched: Before | null = null;
  try {
    untouched = await before(taskId);
    const base = await loadBase(taskId, opts.actingUserId);
    await enterRun(taskId, freshRun(taskId));
    // 与 single 的 fresh run 对齐:已验收任务被重跑(Cron 到点 / fire),旧「已验收」
    // 牌子当场摘掉——新一版讨论不能躲在旧牌子下继续。
    await reopenAcceptedStage(taskId);

    // Title the task from its topic (concurrent, non-blocking) like a single task.
    if (base.task.autoTitle) void genDuetTitle(taskId, base.cfg.topic, base.exA, base.cwd, base.runOwner);

    const ctx: Ctx = { ...blankCtx(taskId, base), start: { hold: holdOf(taskId, opts.origin ?? "user"), begun: () => { untouched = null; } } };
    if (!(await openDiscussion(ctx, ["A", "B"])) || !(await runRebuttalLoop(ctx))) return true;
    await finishDiscussion(ctx);
  } catch (err) {
    await failDuet(taskId, err, untouched);
  } finally {
    // 这一轮已经给出结论(成败都落进了任务状态),对调用方就是「真的启动过」—— 把那张
    // 启动回执补上。它平时由 `trackRun` 发,而 duet 在一个进程都没起就被闸拦下时压根走不到
    // 那里,于是 `seatThenStart` 回 409「任务未通过启动检查,尚未启动,请稍后重试」:两头都
    // 不对,而且重试多少次都是同一句。「一步都没跑」那一种在上面 `if (!turn) return false`
    // 就分走了,走到这儿的每条出路都已经结算过。
    // 开工前被暂停撤回的也补(同单飞,task-run.ts):放开之后由分组继续、接着跑来起它,定时的那一班照常算用掉——不补的话,
    // 下一个 tick 会拿同一班再起一场。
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
  let untouched: Before | null = null;
  try {
    const was = untouched = await before(taskId);
    const found = readRecord(taskId, was.run);
    const owed = await pendingGateNote(taskId);
    if (!hasStopPoint(found, !!owed)) {
      handedOff = true;
      return await runDuet(taskId, { ...opts, turnHeld: turn });
    }
    const hold = holdOf(taskId, opts.origin ?? "user");
    if (!["A", "B"].includes(lastSpoken(found.rows)!.speaker!)) {
      // A retired code-writing turn failed. The discussion itself is already a
      // valid /duet result, so retrying the historical task now settles it there.
      refuseIfStopped(taskId, await hold?.() ?? null);
      await completeRun(taskId, { from: was.status });
      return true;
    }

    const base = await loadBase(taskId, opts.actingUserId);
    const round = lastRound(found.rows);
    const guess = !owed; // 欠着人说的那句时,重来要重来的是它,不去猜上一轮发言说没说完
    const rows = settledRows(found.rows, guess);
    const { unopened, note, missing, rebutting, closing } = resumePoint(rows, round, found.rows);
    const ctx: Ctx = {
      ...await ctxFromRecord(taskId, base, { rows, since: found.since }), round,
      // 没说完的那几行等真的开工了才从文件里撤:撤早了又被拦下来,下一次就认不出那一轮谈到一半。
      start: { hold, begun: () => { if (untouched) dropUnfinished(taskId, was.run, guess); untouched = null; } },
    };
    await enterRun(taskId);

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
    } else if (rebutting) {
      // 说到一半的那一轮先补齐,欠不欠着人的话都一样。
      if (missing.includes("A") && !(await redo("A", P.evolve(ctx.lastB, round)))) return true;
      if (missing.includes("B") && !canSettle(ctx) && !(await redo("B", P.evolve(ctx.lastA, round)))) return true;
    } else if (round > 1) {
      ctx.round = round - 1; // 人的话没送到、白起的一轮:跟着那句话整轮重来
    }
    // 人说的那句还欠着:接下来谈它(finishDiscussion 一进去就补),不再接着互相反驳。
    if (!owed && !closing && !(await runRebuttalLoop(ctx))) return true;
    await finishDiscussion(ctx);
  } catch (err) {
    await failDuet(taskId, err, untouched);
  } finally {
    if (!handedOff) {
      acknowledgeTaskStart(taskId); // 理由同 runDuet
      releaseTurn(taskId, turn);
    }
  }
  return true;
}

// Resume a duet that is parked at a gate but whose in-memory gate was lost (the
// server restarted). Rebuilds state from the persisted transcript + sessions and
// applies the human's gate action, so the gate keeps working across restarts.
export async function resumeAtGate(
  taskId: string,
  action: GateAction,
  opts: { turnHeld?: TurnIdentity | null; actingUserId?: string | null; automatic?: boolean; seated?: boolean } = {},
): Promise<boolean> {
  // `seated` = 为这次起跑占着队列的执行位(状态是 queued)。
  // 占不到 = 确有回合在跑(活着的 duet 停在闸口时也占着这把锁,那种情况 resolveGate
  // 已经就地处理了,根本走不到这儿)。
  const turn = await acquireDuetTurn(taskId, opts.turnHeld, opts.automatic ? { seated: !!opts.seated } : null);
  if (!turn) return false;
  let began = !opts.automatic;
  try {
    const base = await loadBase(taskId, opts.actingUserId);
    const run = await currentRun(taskId);
    // 读不了记录往外抛（这一轮记失败、报出原因），不从第一轮失忆地续谈（record.ts）。
    const ctx = await ctxFromRecord(taskId, base, readRecord(taskId, run));
    // 关门那一行带上被关的那扇门的版本,和开门行配成一对(重启后内存里的门没了,版本取最近一次发出去的号)。
    let closing = 0;
    try { closing = await lastOpenedGateVersion(taskId); } catch { /* 读不了就不带版本,跟老记录一样 */ }
    const reopen = async () => {
      recordGateEvent({ type: "duet.gate", taskId, gate: "G1", open: false, ...(closing ? { version: closing } : {}) });
      await enterRun(taskId, run?.ended ? { ...run, ended: false } : undefined); // 收了口又谈起来的还是那一场
    };
    // 人点的当场就进「在跑」(停止按钮认它);系统自己接着谈的等 CLI 真起来才动:起跑前被停下、按住时,门、状态、
    // 意见全在原处,没有东西要往回改。
    if (opts.automatic) ctx.start = { hold: async () => await noteResumeHold(taskId, opts.seated) ? "paused" : null, begun: () => { began = true; return reopen(); } };
    else await reopen();

    if (action.kind === "reject" || action.kind === "approve") await settleGateNote(taskId);
    if (action.kind === "reject") { await cancelRun(taskId); return true; }
    if (action.kind === "approve") { await completeRun(taskId, { decided: true }); return true; }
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
    const at = await speak(ctx, "A", round, prompt, { ask: kind === "ask", launch, extra: { forNote: true } });
    if (failed(at)) throw new Error(`讨论者 A 在回炉轮失败${at.error ? `：${at.error}` : ""}`);
    applyTurn(ctx, "A", at);
    await delivered(); // 答出来了就是收到了,哪怕回执一直没落定
  }
  if (tgt !== "A") {
    const bt = await speak(ctx, "B", round, prompt, { ask: kind === "ask", launch: tgt === "B" ? launch : undefined, extra: { forNote: true } });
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
    const approved = await runGate(ctx, async (k, t, target, files) => {
      await reDiscuss(ctx, k, t, target, files);
      await synthesizePlan(ctx); // 回炉/澄清后方案已过时,重新合稿再开门
    }, () => ({
      consensus: isConsensus(ctx),
      consensusBy: consensusBy(ctx),
      conclusionA: ctx.conclusionA ?? null,
      conclusionB: ctx.conclusionB ?? null,
    }));
    return approved ? await completeRun(taskId, { decided: true }) : await cancelRun(taskId);
  }
  await stillAllowed(ctx);
  await completeRun(taskId); // 讨论结束,共同方案(合稿)即是产出
}

// Open a HITL gate and act on the human's decision; loops on inject/ask. The
// optional getInfo() supplies the current consensus + both conclusions so the
// gate UI can show "已达成共识" vs "分歧待裁决" (re-evaluated each loop in case a
// re-discussion changed things).
async function runGate(
  ctx: Ctx,
  reAction: (kind: "inject" | "ask", text: string, target?: "A" | "B", attachments?: string[]) => Promise<void>,
  getInfo?: () => { consensus: boolean; consensusBy?: DuetConsensusBy; conclusionA: string | null; conclusionB: string | null },
): Promise<boolean> {
  const { taskId } = ctx;
  while (true) {
    await stillAllowed(ctx); // 接着谈可能一个 CLI 都没起就走到这儿:停着的不开门
    // 每开一次门领一个新版本(理由见 gate-version.ts),在库里落定了才往下开:领不到就抛出去由外层 failDuet
    // 落成失败,这扇门不开、卡片不推,状态也还没写成 awaiting_review(那样重启补救会拿上一扇门的号放行)。
    // 这扇门摆给人看的方案跟号一起落库:飞书卡片按号去取正文,不从 transcript 里「最近一次开门」借。
    const info = getInfo?.();
    const version = await nextGateVersion(taskId, info ?? null);
    await openGate(taskId);
    // 走到门上就算开工了;之后人在门上说话是人点的,不再按起跑来源问准不准。跟登记门之间没有 await。
    void ctx.start?.begun();
    ctx.start = undefined;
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
