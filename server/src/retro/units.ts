// 「还有哪些没整理」：拿回合（session_turns）和审查结论（free_review_rounds）减去记账表 retro_units。
//
// 排队不在内存里另记一份：账就是这张表，减出来的就是队。重启不丢、不重复；「打开时补齐」、
// 「补历史」、「重新整理某一天」都是对同一份差集换个筛法。
//
// 一个回合的身份是 `turn:<会话>:<回合起点>`，跟 session_turns 的唯一键 `(session_id, started_at)` 同一个。
// 审查回合本身不整理（role = reviewer 的会话）：审查说了什么以那一轮的结论为准，按 `review:<轮次>` 单独记。
//
// 「现在的」和「历史的」按 `retro_meta.since`（本功能第一次跑起来那一刻）切：之前收尾的算补历史，
// 慢慢补、从新到旧；之后的按「任务空闲约两分钟」及时整理。
//
// 记成 unreadable 的（正文那次没读出来）不算整理过：数「还有几个没整理」时照样算它，过了
// `retryBefore` 再拿出来重读一遍。读不到不等于没内容 —— 记成 skipped 就永远补不回来了。
import { dbClient } from "../db/index.js";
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

const TURN_FROM = `
  FROM session_turns st
  JOIN sessions s ON s.id = st.session_id
  JOIN tasks t ON t.id = st.task_id
  LEFT JOIN retro_units u ON u.key = 'turn:' || st.session_id || ':' || st.started_at
  WHERE st.ended_at IS NOT NULL AND s.role <> 'reviewer' AND ${NOT_DONE} AND ${NOT_BOT}`;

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
 * 有没整理单元的日子（本机日期，按收尾时刻切，跟 retro_units.day 同一个口径）。不截断：在库里按天聚合，单元再多也
 * 不会漏掉哪一天（Bot 按天判「回顾整理完没有」用，bot/retro.ts）。
 */
export async function pendingUnitDays(filter: UnitFilter): Promise<Set<string>> {
  const turn = where(filter, "st.ended_at", "st.task_id");
  const review = where(filter, "r.ended_at", "run.task_id");
  const rows = (await dbClient.execute({
    sql: `SELECT DISTINCT date(at, 'localtime') AS day FROM (
        SELECT st.ended_at AS at ${TURN_FROM}${turn.sql}
        UNION ALL
        SELECT r.ended_at AS at ${REVIEW_FROM}${review.sql}
      )`,
    args: { ...turn.args, ...review.args },
  })).rows;
  return new Set(rows.map((row) => String(row.day)));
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
