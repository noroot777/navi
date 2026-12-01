// 工作回顾测试的夹具：临时库、假模型、可拨的时钟、往库里和 runs 目录里造回合。
// 先 import 它（它在第一行就把库指到临时目录），再动态 import 产品模块。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { requireTmpDb } from "./tmp-db.js";

requireTmpDb("retro");

const { db, ensureSchema } = await import("../src/db/index.js");
const schema = await import("../src/db/schema.js");
const worker = await import("../src/retro/worker.js");
await ensureSchema();

export { db, schema, worker };

// ── 假模型：按顺序吐预先排好的回复，记下每次收到的提示词 ─────────────────────
/** 函数可以是异步的：要在「模型正在跑」的那一刻做点什么（比如切档）时用。 */
export type Reply = string | Error | ((prompt: string) => string | Promise<string>);
export const replies: Reply[] = [];
export const prompts: string[] = [];
worker.configureRetro({
  model: async (prompt) => {
    prompts.push(prompt);
    const next = replies.shift();
    if (next === undefined) throw new Error(`没排回复却被调了一次：${prompt.slice(0, 80)}`);
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(prompt) : next;
  },
});
export const reply = (...items: Reply[]) => replies.push(...items);

// ── 时钟：本地 2026-11-d h:m ─────────────────────────────────────────────────
let clockMs = 0;
worker.configureRetro({ now: () => clockMs });
export const local = (d: number, h: number, m: number, s = 0) => new Date(2026, 10, d, h, m, s);
export const iso = (d: number, h: number, m: number, s = 0) => local(d, h, m, s).toISOString();
export const setClock = (d: number, h: number, m: number) => { clockMs = local(d, h, m).getTime(); };
export const advance = (ms: number) => { clockMs += ms; };

// ── 造数据 ───────────────────────────────────────────────────────────────────
const RS = "\x1e";
const line = (obj: object) => `${RS}${JSON.stringify(obj)}\n`;
const transcripts = new Map<string, string>();
let seq = 0;

export async function addProject(id: string, name = id): Promise<void> {
  await db.insert(schema.projects).values({ id, name, repoPath: "/tmp/none", createdAt: iso(1, 0, 0) });
}

export async function addTask(id: string, projectId: string, title = id): Promise<void> {
  await db.insert(schema.tasks).values({ id, projectId, title, body: "", status: "done", mode: "single", createdAt: iso(1, 0, 0), updatedAt: iso(1, 0, 0) });
}

export const transcriptPath = (taskId: string, sessionId: string) => join(process.env.NAVI_RUNS_DIR!, taskId, `${sessionId}.md`);

/** 一个收了尾的回合：会话行（第一次时建）、回合行、正文。`write: false` = 不写正文文件（模拟读不到）。 */
export async function addTurn(taskId: string, sessionId: string, start: string, end: string, user: string, agent: string, opts: { write?: boolean } = {}): Promise<void> {
  if (!transcripts.has(sessionId)) {
    transcripts.set(sessionId, "");
    await db.insert(schema.sessions).values({ id: sessionId, taskId, role: "single", agentType: "claude", executor: "claude", startedAt: start });
  }
  transcripts.set(sessionId, transcripts.get(sessionId)!
    + line({ t: "user", text: user, at: start, seq: ++seq, turnStartedAt: start })
    + line({ t: "agent", at: start, seq: ++seq, turnStartedAt: start }) + `${agent}\n`
    + line({ t: "agentEnd", at: end, seq: ++seq, turnStartedAt: start }));
  if (opts.write !== false) writeTranscript(taskId, sessionId);
  await db.insert(schema.sessionTurns).values({ id: `${sessionId}-${start}`, sessionId, taskId, cwd: null, startedAt: start, endedAt: end, outcome: "completed" });
}

export function writeTranscript(taskId: string, sessionId: string): void {
  mkdirSync(join(process.env.NAVI_RUNS_DIR!, taskId), { recursive: true });
  writeFileSync(transcriptPath(taskId, sessionId), transcripts.get(sessionId)!);
}

export const long = (text: string) => `${text}。${"细节说明，".repeat(80)}`;

export const stepJson = (items: object[], decisions: object[] = []) => JSON.stringify({ skip: false, items, decisions });
export const item = (event: string, day: string, extra: object = {}) => ({
  event, day, gist: "这天的进展", open: null, state: "moving", summary: "来龙去脉。",
  steps: [{ time: "10:00", who: "you", text: "提了要求" }, { time: "10:04", who: "agent", text: "做了一版" }], ...extra,
});
export const consolidated = (events: object[], extra: object = {}) => JSON.stringify({ merge: [], events, decisions: [], ...extra });
export const dayEvent = (event: string, extra: object = {}) => ({
  event, title: "标题", summary: "来龙去脉。", state: "moving", gist: "这天的进展", open: null,
  steps: [{ time: "10:00", who: "agent", text: "做了一步" }], ...extra,
});

export async function ledger(): Promise<Record<string, string>> {
  return Object.fromEntries((await db.select().from(schema.retroUnits)).map((u) => [u.key, u.status]));
}
