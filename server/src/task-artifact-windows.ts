import { asc, inArray } from "drizzle-orm";
import { relative, sep } from "node:path";
import { db } from "./db/index.js";
import { monitors } from "./db/schema-monitors.js";
import { sessionTurns, sessions } from "./db/schema.js";
import type { WorkspaceRoot } from "./file-browser.js";
import type { PathLens } from "./task-artifact-paths.js";
import { activeTurnStarts, unconfirmedTurns } from "./session-turns.js";
import { isDiagnosticSession } from "./turn-failure.js";

// 「它什么时候在写这个目录」——共享工作区上能把任务分开的线索。区间从三处来：
//   • `session_turns` —— 每个回合一行，精确，首选；
//   • `sessions` —— 没有回合记录的老会话只能退回整条寿命。它跨回合复用，中间可能空了几个钟头，
//     所以只是估的；
//   • `monitors` —— 哨兵的生命周期。回合结束不等于它挂的后台工作结束。
//
// 「记录缺了」既不能当成「一直在跑」（串台），也不能当成「没跑过」（漏报）：按估的算（`approx`），
// 并在 `gaps` 里说出来。

/** 一段「它在写这个目录」的时间（毫秒，闭区间；end = Infinity 是还在写）。`approx` = 估出来的。 */
export interface RunWindow {
  start: number;
  end: number;
  approx?: boolean;
}

/** 估出来的区间末端的宽限：收尾之后可能还有输出落盘。 */
const TURN_GRACE_MS = 10 * 60 * 1000;
/**
 * 精确区间末端的余量，只够盖住「收尾那一刻正在写的那个文件」。不给十分钟：前一个任务收工、后一个
 * 接着开工时，宽限会把后者做的图认成前者的。真有后台产出，哨兵自己的区间会单独并进来。
 */
const SETTLE_MS = 2000;
/** 结算没留下收尾时刻的会话，从最后一个回合起算这么长。不能当成「开放到现在」。 */
const UNSETTLED_RUN_MS = 6 * 60 * 60 * 1000;
/** 会话行和回合行上的起点来自两次不同的写，差几百毫秒正常，超过这个数才算另一个回合。 */
const TURN_SKEW_MS = 1000;

/** 各类记录缺口怎么说，`n` 是几处。按这个顺序显示，一类只说一句。 */
const GAP_TEXT = {
  legacy: (n: number) => `有 ${n} 段运行只记下了会话的起止、没有逐回合记录，那几段里别人做的东西可能混进来`,
  early: (n: number) => `有 ${n} 段早期运行在逐回合记录之前，只能按整段会话算`,
  missing: (n: number) => `有 ${n} 次运行连开始都没在库里留下记录（写入失败或异常重启），只能把整段会话算进来`,
  unsettled: (n: number) => `有 ${n} 次运行开始了却没留下收尾时刻（异常退出或写入失败），那一段只能估到下一次运行开始`,
  upgraded: (n: number) => `有 ${n} 段会话在逐回合记录升级之前就跑过，升级前那部分缺没缺记录无从得知`,
  unmigrated: (n: number) => `有 ${n} 段会话还没完成逐回合记录的升级（升级那一步没跑成），它这部分缺没缺记录无从得知，只能按整段会话算`,
  monitor: (n: number) => `有 ${n} 个后台任务（哨兵）没留下收尾时刻，那一段只能按它的到期时刻估`,
  lastTurn: (n: number) => `有 ${n} 次运行的最后一个回合没留下记录（异常收尾），那一段只能按会话收尾时刻估`,
  stale: (n: number) => `有 ${n} 处运行记录指向的工作目录已经不在了（独立工作区被删），只能按这个目录算`,
};
type Gap = keyof typeof GAP_TEXT;

/** 合并重叠的区间。精确的和估的分开合：估的那一段通常把精确的整个套住，混着合就分不出来了。 */
function mergeWindows(spans: readonly RunWindow[]): RunWindow[] {
  return [false, true].flatMap((approx) => {
    const merged: RunWindow[] = [];
    for (const { start, end } of spans.filter((span) => !!span.approx === approx).sort((a, b) => a.start - b.start)) {
      const last = merged.at(-1);
      if (last && start <= last.end) last.end = Math.max(last.end, end);
      else merged.push({ start, end, approx });
    }
    return merged;
  });
}

/**
 * 一条记录说的目录，跟我们正在看的这个算不算同一摊活：
 *   `exact`     就是这个目录，或者它底下的子目录（进子项目跑的命令、哨兵的工作目录常常是这样）。
 *               别的任务的隔离工作区也长在这棵树下，那是另一摊活，不算；
 *   `stale`     记下来的目录已经不在了（worktree 被删，面板退到主仓展示），或者没记目录：无从查证，
 *               接受，但算估的；
 *   `elsewhere` 目录还在，只是不是这个：产物该在那儿看，排除。
 */
async function dirVerdict(recorded: string, root: WorkspaceRoot, lens: PathLens): Promise<"exact" | "stale" | "elsewhere"> {
  if (!recorded) return "stale";
  if (await lens.underDir(recorded, root.path)) {
    const inner = relative(await lens.canonical(root.path), await lens.canonical(recorded)).split(sep);
    if (!inner.includes(".worktrees") && !inner.includes(".claude")) return "exact";
  } else if (!root.repo || !(await lens.underDir(recorded, root.repo))) {
    return "elsewhere";
  }
  return (await lens.dirExists(recorded)) ? "elsewhere" : "stale";
}

/**
 * 「这些任务在写这个目录」的那几段。
 *
 * 只收 id，刻意不看任务状态：「这一刻还在写吗」只由写端的活动身份登记回答（`session-turns.ts` 的
 * 内存册子，进程重启即清空）。状态列和会话行上的 `ended_at` 都是二手快照，写库失败就会过时。
 */
export async function runWindows(
  owners: readonly { id: string }[],
  root: WorkspaceRoot,
  lens: PathLens,
  options: {
    /** 不核对目录，在哪儿跑的都算。只给找「同时在跑的别的任务」用（`task-artifact-rivals.ts`）。 */
    anywhere?: boolean;
  } = {},
): Promise<{ windows: RunWindow[]; gaps: string[] }> {
  const ids = owners.map((row) => row.id);
  const [sessionRows, turnRows, monitorRows] = await Promise.all([
    db.select({
      id: sessions.id,
      cwd: sessions.cwd,
      worktreePath: sessions.worktreePath,
      startedAt: sessions.startedAt,
      endedAt: sessions.endedAt,
      turnStartedAt: sessions.turnStartedAt,
      // 这三列只为认出诊断会话（`isDiagnosticSession`），少一列就认不出来。
      cliSessionId: sessions.cliSessionId,
      commandLine: sessions.commandLine,
      exitStatus: sessions.exitStatus,
      turnsStarted: sessions.turnsStarted,
      turnsLost: sessions.turnsLost,
      turnsBase: sessions.turnsBase,
      turnsBaseApprox: sessions.turnsBaseApprox,
      activeMs: sessions.activeMs,
    }).from(sessions).where(inArray(sessions.taskId, ids)),
    db.select().from(sessionTurns).where(inArray(sessionTurns.taskId, ids)).orderBy(asc(sessionTurns.startedAt)),
    db.select({
      cwd: monitors.cwd,
      startedAt: monitors.startedAt,
      endedAt: monitors.endedAt,
      expiresAt: monitors.expiresAt,
      status: monitors.status,
    }).from(monitors).where(inArray(monitors.taskId, ids)),
  ]);

  const whereWas = async (cwd: string | null | undefined, fallback?: string | null) =>
    options.anywhere ? "exact" : dirVerdict((cwd ?? fallback ?? "").trim(), root, lens);
  const spans: RunWindow[] = [];
  const add = (start: number, end: number, approx: boolean) => spans.push({ start, end: Math.max(end, start), approx });
  const counts = new Map<Gap, number>();
  const gap = (kind: Gap, n = 1) => counts.set(kind, (counts.get(kind) ?? 0) + n);

  // 回合分两份收：`coverage` 不过目录核对，只用来判「这条会话的记录全不全」——那是会话自己的属性，
  // 跟正在看哪个目录无关；`turnsBySession` 是落在这个目录上的，用来出区间。
  const coverage = new Map<string, Set<string>>();
  const turnsBySession = new Map<string, typeof turnRows>();
  for (const turn of turnRows) {
    // 按起点去重：重复行不能当成多跑了一轮，那会抵掉另一轮的真缺口。
    coverage.set(turn.sessionId, (coverage.get(turn.sessionId) ?? new Set()).add(turn.startedAt));
    const verdict = await whereWas(turn.cwd);
    if (verdict === "elsewhere") continue;
    const recorded = turnsBySession.get(turn.sessionId);
    if (recorded) recorded.push(turn);
    else turnsBySession.set(turn.sessionId, [turn]);
    const start = Date.parse(turn.startedAt);
    const end = Date.parse(turn.endedAt ?? "");
    // 没收口的留到下面：是正在跑还是真缺口，拿到整条会话才看得出来。
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const stale = verdict === "stale";
    if (stale) gap("stale");
    add(start, end + (stale ? TURN_GRACE_MS : SETTLE_MS), stale);
  }

  for (const row of sessionRows) {
    // 只为「把启动错误显示出来」而建的会话不是运行证据，否则一个没跑起来的任务也会拿到区间。
    if (isDiagnosticSession(row)) continue;
    const verdict = await whereWas(row.cwd, row.worktreePath);
    if (verdict === "elsewhere") continue;
    const start = Date.parse(row.startedAt ?? "");
    if (!Number.isFinite(start)) continue;
    if (verdict === "stale") gap("stale");
    const ended = Date.parse(row.endedAt ?? "");
    const turnStart = Date.parse(row.turnStartedAt ?? "");
    /** 从某个回合起点估到收尾：有收尾时刻按它，没有就按兜底时长。 */
    const guessEnd = (from: number, ran = UNSETTLED_RUN_MS) =>
      (Number.isFinite(ended) ? ended : from + ran) + TURN_GRACE_MS;
    const addLifespan = () => add(
      start,
      guessEnd(Number.isFinite(turnStart) ? Math.max(start, turnStart) : start, Math.max(row.activeMs ?? 0, UNSETTLED_RUN_MS)),
      true,
    );

    // 还在飞：从登记在册的最早那个起点开到无穷。拿现在的时刻当上限会漏掉刚落盘的文件。
    const activeStarts = activeTurnStarts(row.id);
    const live = activeStarts.size > 0;
    if (live) {
      const from = Math.min(...[...activeStarts].map((at) => Date.parse(at)).filter(Number.isFinite));
      add(Number.isFinite(from) ? from : (Number.isFinite(turnStart) ? turnStart : start), Number.POSITIVE_INFINITY, false);
    }

    const recorded = turnsBySession.get(row.id) ?? [];
    if (!recorded.length) {
      if (!live) addLifespan();
      gap("legacy");
      continue;
    }

    const known = coverage.get(row.id)!;
    const starts = [...known].map((at) => Date.parse(at)).filter(Number.isFinite).sort((a, b) => a - b);

    // 开了没收口，又不是正在跑的那一轮（按身份比，同一条会话上可能还躺着上次崩掉留下的）：估到下一个
    // 回合的起点，没有下一轮就估到会话收尾。
    for (const turn of recorded) {
      const openAt = Date.parse(turn.startedAt);
      if (turn.endedAt || !Number.isFinite(openAt) || activeStarts.has(turn.startedAt)) continue;
      const next = starts.find((at) => at > openAt);
      add(openAt, next ?? (Number.isFinite(ended) ? ended + SETTLE_MS : guessEnd(openAt)), true);
      gap("unsettled");
    }

    // 对账：开过几个回合（`turns_base + turns_started`）跟留下记录的回合数比，再加上写端自己记的
    // 「开始那一批没写成」。升级没跑完的老行（`turns_base_approx` 为空）旧计数口径不同，减不得，
    // 整条按未知算；回填过的（为真）基数只是下界，照实说一句。
    const migrated = row.turnsBaseApprox != null;
    if (!migrated) gap("unmigrated");
    else if (row.turnsBaseApprox) gap("upgraded");
    const expected = migrated && row.turnsStarted != null ? (row.turnsBase ?? 0) + row.turnsStarted : 0;
    const missing = Math.max(0, expected - known.size) + (row.turnsLost ?? 0) + unconfirmedTurns(row.id);
    if (missing) gap("missing", missing);
    // 缺的是哪几段无从得知，只能把整条寿命算成估的。
    if ((missing || !migrated) && !live) addLifespan();

    // 最早那条记录明显晚于会话起点：中间是有回合记录之前跑的。
    if (starts.length && starts[0]! - start > TURN_SKEW_MS) {
      add(start, starts[0]!, true);
      gap("early");
    }
    // 会话行说最后一个回合比所有记录都晚：那一轮没留下行。
    if (!live && Number.isFinite(turnStart) && starts.length && turnStart - starts.at(-1)! > TURN_SKEW_MS) {
      add(turnStart, guessEnd(turnStart), true);
      gap("lastTurn");
    }
  }

  for (const row of monitorRows) {
    const verdict = await whereWas(row.cwd);
    if (verdict === "elsewhere") continue;
    const start = Date.parse(row.startedAt ?? "");
    if (!Number.isFinite(start)) continue;
    const stale = verdict === "stale";
    if (stale) gap("stale");
    const ended = Date.parse(row.endedAt ?? "");
    if (row.status === "running" && !row.endedAt) {
      add(start, Number.POSITIVE_INFINITY, stale);
    } else if (Number.isFinite(ended)) {
      add(start, ended + SETTLE_MS, stale);
    } else {
      // 停了却没留下收尾时刻（进程没了、没来得及写）：按到期时刻估。
      const expires = Date.parse(row.expiresAt ?? "");
      add(start, (Number.isFinite(expires) ? expires : Date.now()) + TURN_GRACE_MS, true);
      gap("monitor");
    }
  }

  return {
    windows: mergeWindows(spans),
    gaps: (Object.keys(GAP_TEXT) as Gap[]).filter((kind) => counts.has(kind)).map((kind) => GAP_TEXT[kind](counts.get(kind)!)),
  };
}

/** 这个时刻落在哪一类区间里：精确的优先，其次估的，都不在就是 null。 */
export function windowHit(ms: number | null, windows: readonly RunWindow[]): "exact" | "approx" | null {
  if (ms === null || !Number.isFinite(ms)) return null;
  const hits = windows.filter((window) => ms >= window.start && ms <= window.end);
  if (!hits.length) return null;
  return hits.some((window) => !window.approx) ? "exact" : "approx";
}

export const withinWindows = (ms: number | null, windows: readonly RunWindow[]) => windowHit(ms, windows) !== null;
