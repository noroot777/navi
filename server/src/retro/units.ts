// 「还有哪些没整理」：拿回合（session_turns）和审查结论（free_review_rounds）减去记账表 retro_units。
//
// 排队不在内存里另记一份：账就是这张表，减出来的就是队。重启不丢、不重复；「打开时补齐」、
// 「补历史」、「重新整理某一天」都是对同一份差集换个筛法。
//
// 一个回合的身份是 `turn:<会话>:<回合起点>`，跟 session_turns 的唯一键 `(session_id, started_at)` 同一个。
// 审查和顾问的回合本身不整理（role = reviewer / advisor 的会话）：审查说了什么以那一轮的结论为准，按 `review:<轮次>` 单独记。
//
// 「现在的」和「历史的」按 `retro_meta.since`（本功能第一次跑起来那一刻）切：之前收尾的算补历史，
// 慢慢补、从新到旧；之后的按「任务空闲约两分钟」及时整理。
//
// 记成 unreadable 的（正文那次没读出来）不算整理过：数「还有几个没整理」时照样算它，过了
// `retryBefore` 再拿出来重读一遍。读不到不等于没内容 —— 记成 skipped 就永远补不回来了。
import { NON_EXECUTOR_ROLES } from "../session-role.js";
import { localDay } from "@navi/shared/retro";
import { dbClient } from "../db/index.js";
import { activeTurnIdentities } from "../session-turn-registry.js";
import type { InValue } from "../db/node-sqlite-client.js";

export type RetroUnit = {
  key: string;
  kind: "turn" | "review";
  taskId: string;
  projectId: string;
  /** 回合：会话 id；审查：轮次 id。 */
  sessionId: string;
  /** 回合起点；审查轮次的开始时刻。 */
  startedAt: string;
  /** 收尾时刻，日子按它切。 */
  at: string;
};

export const turnUnitKey = (sessionId: string, startedAt: string) => `turn:${sessionId}:${startedAt}`;
export const reviewUnitKey = (roundId: string) => `review:${roundId}`;

export type UnitFilter = {
  taskId?: string;
  projectId?: string;
  /** 只要这几个项目的（多人模式下按调用者看得见的项目裁）。 */
  projectIds?: readonly string[];
  /** 读不出正文的，上次试在这一刻之前的才再拿出来；不给 = 都算（只计数时用）。 */
  retryBefore?: string;
  /** 收尾时刻 >= from（ISO）。 */
  from?: string;
  /** 收尾时刻 < to（ISO）。 */
  to?: string;
  limit?: number;
  order?: "asc" | "desc";
};

/** 服务端本地某一天的 [起, 止)，ISO（UTC）。库里的时刻都是 toISOString 写的，按字符串比就是按时间比。 */
export function dayRange(day: string): { from: string; to: string } {
  const start = new Date(`${day}T00:00:00`);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { from: start.toISOString(), to: end.toISOString() };
}

function where(filter: UnitFilter, at: string, task: string): { sql: string; args: Record<string, InValue> } {
  const parts: string[] = [];
  const args: Record<string, InValue> = {};
  if (filter.taskId) { parts.push(`${task} = :task`); args.task = filter.taskId; }
  if (filter.projectId) { parts.push("t.project_id = :project"); args.project = filter.projectId; }
  if (filter.projectIds) {
    const names = filter.projectIds.map((projectId, i) => {
      args[`p${i}`] = projectId;
      return `:p${i}`;
    });
    parts.push(names.length ? `t.project_id IN (${names.join(", ")})` : "0");
  }
  args.retry = filter.retryBefore ?? "9999";
  if (filter.from) { parts.push(`${at} >= :from`); args.from = filter.from; }
  if (filter.to) { parts.push(`${at} < :to`); args.to = filter.to; }
  return { sql: parts.map((part) => ` AND ${part}`).join(""), args };
}

const NOT_DONE = "(u.key IS NULL OR (u.status = 'unreadable' AND u.processed_at < :retry))";
// Bot 的对话不整理（它不是任何项目里的活，见 bot/registry.ts）。
const NOT_BOT = "t.project_id NOT IN (SELECT id FROM projects WHERE bot_id IS NOT NULL)";

const EXECUTOR_ONLY = `s.role NOT IN (${NON_EXECUTOR_ROLES.map(role => `'${role}'`).join(", ")})`;
const TURN_FROM = `
  FROM session_turns st
  JOIN sessions s ON s.id = st.session_id
  JOIN tasks t ON t.id = st.task_id
  LEFT JOIN retro_units u ON u.key = 'turn:' || st.session_id || ':' || st.started_at
  WHERE st.ended_at IS NOT NULL AND ${EXECUTOR_ONLY} AND ${NOT_DONE} AND ${NOT_BOT}`;

const REVIEW_FROM = `
  FROM free_review_rounds r
  JOIN free_review_runs run ON run.id = r.run_id
  JOIN tasks t ON t.id = run.task_id
  LEFT JOIN retro_units u ON u.key = 'review:' || r.id
  WHERE r.ended_at IS NOT NULL AND r.conclusion IS NOT NULL AND trim(r.conclusion) <> '' AND ${NOT_DONE} AND ${NOT_BOT}`;

/** 没整理过的回合与审查结论，按收尾时刻排。 */
export async function pendingUnits(filter: UnitFilter): Promise<RetroUnit[]> {
  const order = filter.order === "desc" ? "DESC" : "ASC";
  const limit = Math.max(1, Math.min(filter.limit ?? 500, 5000));
  const turn = where(filter, "st.ended_at", "st.task_id");
  const review = where(filter, "r.ended_at", "run.task_id");
  const [turns, reviews] = await Promise.all([
    dbClient.execute({
      sql: `SELECT st.session_id AS sid, st.started_at AS started, st.ended_at AS at, st.task_id AS task, t.project_id AS project
        ${TURN_FROM}${turn.sql} ORDER BY st.ended_at ${order} LIMIT ${limit}`,
      args: turn.args,
    }),
    dbClient.execute({
      sql: `SELECT r.id AS rid, r.started_at AS started, r.ended_at AS at, run.task_id AS task, t.project_id AS project
        ${REVIEW_FROM}${review.sql} ORDER BY r.ended_at ${order} LIMIT ${limit}`,
      args: review.args,
    }),
  ]);
  const units: RetroUnit[] = [
    ...turns.rows.map((row) => ({
      key: turnUnitKey(String(row.sid), String(row.started)),
      kind: "turn" as const,
      taskId: String(row.task),
      projectId: String(row.project),
      sessionId: String(row.sid),
      startedAt: String(row.started),
      at: String(row.at),
    })),
    ...reviews.rows.map((row) => ({
      key: reviewUnitKey(String(row.rid)),
      kind: "review" as const,
      taskId: String(row.task),
      projectId: String(row.project),
      sessionId: String(row.rid),
      startedAt: String(row.started),
      at: String(row.at),
    })),
  ];
  units.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0) * (order === "DESC" ? -1 : 1));
  return units.slice(0, limit);
}

/**
 * 有没整理单元的任务，按各自最早那个的收尾时刻排（老的在前）。挑「哪条任务空闲了」从这里挑，
 * 不从前几百个单元里挑：那几百个要是全属于还在跑的任务，后面早就空闲的任务就永远轮不到。
 */
export async function pendingTasks(filter: UnitFilter): Promise<{ taskId: string; projectId: string; first: string }[]> {
  const turn = where(filter, "st.ended_at", "st.task_id");
  const review = where(filter, "r.ended_at", "run.task_id");
  const rows = (await dbClient.execute({
    sql: `SELECT task, max(project) AS project, min(at) AS first FROM (
        SELECT st.task_id AS task, t.project_id AS project, st.ended_at AS at ${TURN_FROM}${turn.sql}
        UNION ALL
        SELECT run.task_id AS task, t.project_id AS project, r.ended_at AS at ${REVIEW_FROM}${review.sql}
      ) GROUP BY task ORDER BY first ASC`,
    // 两段用的是同一份筛法，参数同名同值，合成一份。
    args: { ...turn.args, ...review.args },
  })).rows;
  return rows.map((row) => ({ taskId: String(row.task), projectId: String(row.project), first: String(row.first) }));
}

/**
 * 没收尾的这一回合（`st` = session_turns）此刻是不是真还在跑，给一段 SQL 条件（要用的参数写进 `args`）。
 *
 * **只问写端的活动登记**（session-turn-registry.ts：开跑的那一刻登记、每个出口注销、进程重启即清空），不从库里推：
 * 「开始了没收口」下面压着正在写和当初崩了没收口两种情况，任务状态、会话行上的当前回合起点、会话先后都分不出来 ——
 * 团队调度台排在队首那一轮还在跑时，补的一句话已经把会话行的 `turn_started_at` 改成了排在后面的那一轮；任务后来又跑起来，
 * `running` 对崩过的老行也成立。登记里两轮都在，崩过的老行不在，所以这一刻谁在写只问它。
 * 不在册的未收口老行：不知道它跑到了哪儿，读端只认它开始的那一刻。
 */
export function turnLive(args: Record<string, InValue>): string {
  const live = activeTurnIdentities().map(({ sessionId, startedAt }, i) => {
    args[`ls${i}`] = sessionId;
    args[`lt${i}`] = startedAt;
    return `(st.session_id = :ls${i} AND st.started_at = :lt${i})`;
  });
  return live.length ? `(st.ended_at IS NULL AND (${live.join(" OR ")}))` : "0";
}
/**
 * 没收尾的这一审查轮（`r` = free_review_rounds）此刻是不是还在审：它自己的状态说了算 —— 那一列由审查的状态机写、落结论时
 * 收（free-review-round.ts），说的就是这一轮本身，不是从别的行推出来的。
 */
export const REVIEW_LIVE = "(r.ended_at IS NULL AND r.status = 'reviewing')";

/**
 * 这段时间 [from, to) 里回顾还没整理完的日子（本机日期）：没整理过的回合 / 审查结论，以及此刻还在跑的回合 / 还在审的轮，
 * **按它实际占的那段时间**覆盖到的每一天都算 —— 不只是收尾那天：昨晚开始、今天才收尾（或者还没收尾）的回合，整理之前
 * 昨天也不算整理完。在库里按（起、止）日子对去重，不截断（Bot 按天判「回顾整理完没有」用，bot/retro.ts）。
 */
export async function pendingUnitDays(filter: { projectIds: readonly string[]; from: string; to: string }): Promise<Set<string>> {
  const scope = where({ projectIds: filter.projectIds }, "", "");
  const args: Record<string, InValue> = { ...scope.args, from: filter.from, to: filter.to, now: new Date().toISOString() };
  const live = turnLive(args);
  const rows = (await dbClient.execute({
    sql: `SELECT DISTINCT date(since, 'localtime') AS first, date(until, 'localtime') AS last FROM (
        SELECT st.started_at AS since, st.ended_at AS until ${TURN_FROM}${scope.sql}
        UNION ALL
        SELECT st.started_at, :now FROM session_turns st JOIN sessions s ON s.id = st.session_id JOIN tasks t ON t.id = st.task_id
          WHERE ${live} AND ${EXECUTOR_ONLY} AND ${NOT_BOT}${scope.sql}
        UNION ALL
        SELECT r.started_at, r.ended_at ${REVIEW_FROM}${scope.sql}
        UNION ALL
        SELECT r.started_at, :now FROM free_review_rounds r JOIN free_review_runs run ON run.id = r.run_id JOIN tasks t ON t.id = run.task_id
          WHERE ${REVIEW_LIVE} AND ${NOT_BOT}${scope.sql}
      ) WHERE since < :to AND until >= :from`,
    args,
  })).rows;
  const lo = localDay(new Date(filter.from));
  const hi = localDay(new Date(Date.parse(filter.to) - 1));
  const days = new Set<string>();
  for (const row of rows) {
    const first = String(row.first) > lo ? String(row.first) : lo;
    const last = String(row.last) < hi ? String(row.last) : hi;
    for (const d = new Date(`${first}T12:00:00`); localDay(d) <= last; d.setDate(d.getDate() + 1)) days.add(localDay(d));
  }
  return days;
}

/** 没整理过的有几个（不取正文，给状态接口用）。 */
export async function countPending(filter: UnitFilter): Promise<number> {
  const turn = where(filter, "st.ended_at", "st.task_id");
  const review = where(filter, "r.ended_at", "run.task_id");
  const [turns, reviews] = await Promise.all([
    dbClient.execute({ sql: `SELECT count(*) AS n ${TURN_FROM}${turn.sql}`, args: turn.args }),
    dbClient.execute({ sql: `SELECT count(*) AS n ${REVIEW_FROM}${review.sql}`, args: review.args }),
  ]);
  return Number(turns.rows[0]?.n ?? 0) + Number(reviews.rows[0]?.n ?? 0);
}

/**
 * 这条任务现在算不算空闲：没有开着的回合（开了 12 小时还没收口的当成收尾没写成，不挡），
 * 最后一个回合收尾也已经过了 `idleMs`。连发几句的时候前一轮刚收尾、下一轮马上就开，等这一下
 * 才不会把同一段对话切成好几份分别送去整理。
 */
export async function taskIdle(taskId: string, nowMs: number, idleMs: number): Promise<boolean> {
  const stale = new Date(nowMs - 12 * 3600_000).toISOString();
  const rows = (await dbClient.execute({
    sql: `SELECT
        (SELECT count(*) FROM session_turns WHERE task_id = :task AND ended_at IS NULL AND started_at >= :stale) AS open,
        (SELECT max(ended_at) FROM session_turns WHERE task_id = :task) AS last`,
    args: { task: taskId, stale },
  })).rows[0];
  if (Number(rows?.open ?? 0) > 0) return false;
  const last = rows?.last ? Date.parse(String(rows.last)) : 0;
  return !last || nowMs - last >= idleMs;
}
