// 记忆快满时的整理（docs/bots.md §3「快满时整理」）。
//
// 一次**不带工具**的模型调用（toolless-cli.ts），用 Bot 自己的执行器。模型只能提两种操作：把几条合成
// 一句、删掉一条；不能新增、不能单独改写。它给的是建议，Navi 逐条核对后才执行：编号得是在用的、
// 同一条不能出现在两个操作里、合并后的那句照样过字数和工作状态两道闸、一次最多动四分之一（合并里
// 每一条都算），超出的、不合格的整条不做并记下原因。删掉、合并掉的进归档，每个操作各记一条历史，
// 用户可以单独撤销。
//
// 什么时候跑：在用的条数到 BOT_MEMORY_TIDY_AT 以后每次新增都问一遍（`maybeTidyMemory`），同一个 Bot
// 同时只跑一次；跑过一次没减下来（模型说没什么可整理、或者失败了），要再多两条或过一小时才再试，
// 不然每记一条就白跑一次模型。用户也可以手动叫一次（POST /bots/:id/memory/tidy）。
import { BOT_MEMORY_LIMIT, BOT_MEMORY_TIDY_AT, BOT_MEMORY_TEXT_MAX, type BotMemoryChangeView } from "@navi/shared/bot-memory";
import type { AgentType } from "@navi/shared";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { tasks } from "../db/schema.js";
import { resolveExecutorFor } from "../executors/index.js";
import { runToollessCli } from "../toolless-cli.js";
import type { BotRow } from "./registry.js";
import { activeMemories, BotMemoryError, checkedMemoryText, commit, type MemoryRow } from "./memory-store.js";

export type TidyOp =
  | { op: "merge"; nos: number[]; text: string }
  | { op: "delete"; no: number; reason?: string };

export interface TidyOutcome {
  applied: BotMemoryChangeView[];
  rejected: { op: unknown; why: string }[];
  /** 模型没跑成、或者说的不是那份 JSON。 */
  error?: string;
}

export type TidyModel = (prompt: string, bot: BotRow) => Promise<string>;

let model: TidyModel | null = null;
/** 换掉整理模型（测试用假的；不调就是 Bot 自己的 CLI 执行器）。 */
export function configureMemoryTidy(opts: { model?: TidyModel | null }): void {
  if (opts.model !== undefined) model = opts.model;
}

const RETRY_AFTER_MS = 60 * 60_000;
const running = new Map<string, Promise<TidyOutcome>>();
const lastTry = new Map<string, { at: number; count: number }>();

/** 一次最多动几条。 */
export const tidyBudget = (count: number) => Math.floor(count / 4);

/** 记了新的之后调：快满了就在后台整理一次。不等结果、不抛。 */
export function maybeTidyMemory(bot: BotRow, count: number): void {
  if (count < BOT_MEMORY_TIDY_AT || running.has(bot.id)) return;
  const last = lastTry.get(bot.id);
  if (last && count < last.count + 2 && Date.now() - last.at < RETRY_AFTER_MS) return;
  void tidyMemory(bot).catch((error) => console.error(`[bot-memory] 整理 ${bot.id} 失败：`, error));
}

/** 整理一次；同一个 Bot 已经在整理就等那一次的结果。 */
export function tidyMemory(bot: BotRow): Promise<TidyOutcome> {
  const existing = running.get(bot.id);
  if (existing) return existing;
  const job = runTidy(bot).finally(() => running.delete(bot.id));
  running.set(bot.id, job);
  return job;
}

async function runTidy(bot: BotRow): Promise<TidyOutcome> {
  const book = await activeMemories(bot.id);
  lastTry.set(bot.id, { at: Date.now(), count: book.length });
  const budget = tidyBudget(book.length);
  if (!budget) return { applied: [], rejected: [] };
  let said: string;
  try {
    said = await (model ?? cliTidyModel)(tidyPrompt(bot, book, budget), bot);
  } catch (error) {
    return { applied: [], rejected: [], error: error instanceof Error ? error.message : String(error) };
  }
  const ops = parseTidyOps(said);
  if (!ops) return { applied: [], rejected: [], error: "整理模型没有按要求只给一个 {\"ops\": [...]} 的 JSON" };
  return applyTidyOps(bot, book, ops, budget);
}

/** 逐条核对、逐条执行。`book` 是给模型看的那一版：编号按它认。 */
export async function applyTidyOps(bot: BotRow, book: MemoryRow[], ops: unknown[], budget: number): Promise<TidyOutcome> {
  const outcome: TidyOutcome = { applied: [], rejected: [] };
  const byNo = new Map(book.map((row) => [row.no, row] as const));
  const used = new Set<number>();
  let touched = 0;
  for (const raw of ops) {
    const reject = (why: string) => { outcome.rejected.push({ op: raw, why }); };
    const op = tidyOpOf(raw);
    if (!op) { reject("只能是 merge（nos + text）或 delete（no）"); continue; }
    const nos = op.op === "merge" ? op.nos : [op.no];
    if (op.op === "merge" && new Set(nos).size < 2) { reject("合并至少要两条不同的"); continue; }
    if (nos.some((no) => !byNo.has(no))) { reject("编号不在记忆里"); continue; }
    if (nos.some((no) => used.has(no))) { reject("同一条不能出现在两个操作里"); continue; }
    if (touched + nos.length > budget) { reject(`超出一次能动的上限（${budget} 条）`); continue; }
    let text = "";
    if (op.op === "merge") {
      try { text = await checkedMemoryText(op.text); } catch (error) { reject(error instanceof Error ? error.message : String(error)); continue; }
    }
    const targets = nos.map((no) => byNo.get(no)!);
    try {
      const change = await commit(bot, {
        op: op.op, actor: "tidy", source: null, reason: op.op === "delete" ? op.reason ?? null : null,
      }, (rows) => {
        // 模型想的这段时间里用户或 Bot 可能动过：落库前按当下再认一遍，变了就不做。
        const current = new Map(rows.map((row) => [row.id, row] as const));
        for (const target of targets) {
          const now = current.get(target.id);
          if (!now || now.status !== "active" || now.text !== target.text) throw new BotMemoryError(`#${target.no} 在整理期间改过了`, 409);
        }
        return op.op === "merge"
          ? [{ memoryId: targets[0]!.id, text, status: "active" as const }, ...targets.slice(1).map((row) => ({ memoryId: row.id, text: row.text, status: "archived" as const }))]
          : [{ memoryId: targets[0]!.id, text: targets[0]!.text, status: "archived" as const }];
      });
      outcome.applied.push(change);
      nos.forEach((no) => used.add(no));
      touched += nos.length;
    } catch (error) {
      reject(error instanceof Error ? error.message : String(error));
    }
  }
  return outcome;
}

function tidyOpOf(raw: unknown): TidyOp | null {
  const value = raw as Record<string, unknown> | null;
  if (!value || typeof value !== "object") return null;
  const isNo = (item: unknown): item is number => Number.isInteger(item);
  if (value.op === "merge" && Array.isArray(value.nos) && value.nos.every(isNo) && typeof value.text === "string") {
    return { op: "merge", nos: value.nos as number[], text: value.text };
  }
  if (value.op === "delete" && isNo(value.no)) {
    return { op: "delete", no: value.no, ...(typeof value.reason === "string" ? { reason: value.reason } : {}) };
  }
  return null;
}

/** 从模型的话里取出 `{"ops": [...]}`：容忍代码围栏和前后的零星文字。 */
export function parseTidyOps(said: string): unknown[] | null {
  const start = said.indexOf("{");
  const end = said.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(said.slice(start, end + 1)) as { ops?: unknown };
    return Array.isArray(parsed.ops) ? parsed.ops : null;
  } catch {
    return null;
  }
}

export function tidyPrompt(bot: BotRow, book: MemoryRow[], budget: number): string {
  const lines = [...book].sort((a, b) => a.no - b.no)
    .map((row) => `#${row.no} · ${row.updatedAt.slice(0, 10)} · ${row.text}`);
  return [
    `你在帮 Navi 整理 Bot「${bot.name}」的记忆本。现在 ${book.length}/${BOT_MEMORY_LIMIT} 条，快满了，要腾出一些位置。`,
    "",
    "只能提两种操作：",
    `- 合并：几条说的是同一件事、或能并成一句 → {"op":"merge","nos":[3,7],"text":"合并后的一句话"}`,
    `- 删除：过时的、重复的、属于工作状态的（进度、提交号、任务 id、一次性的安排）→ {"op":"delete","no":5,"reason":"为什么"}`,
    "",
    "规则：",
    `- 这一次最多动 ${budget} 条（合并里的每一条都算）。宁少勿错，没把握的别动；没什么可整理就给空列表。`,
    `- 合并后的那句不超过 ${BOT_MEMORY_TEXT_MAX} 字、只写一句话，保留原意，不加原来没有的信息。`,
    "- 不能新增，不能单独改写某一条。",
    "",
    `只输出一个 JSON 对象 {"ops":[...]}，不要任何别的文字。`,
    "",
    "记忆（#编号 · 最近改动 · 内容）：",
    ...lines,
  ].join("\n");
}

async function cliTidyModel(prompt: string, bot: BotRow): Promise<string> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, bot.taskId));
  const executor = await resolveExecutorFor({
    executorId: task?.executorId ?? null,
    type: (task?.agentType as AgentType | null) ?? "claude",
    model: task?.model ?? null,
    reasoningEffort: task?.reasoningEffort ?? null,
    owner: bot.ownerUserId,
  });
  return runToollessCli(executor, prompt, { kind: "bot-memory-tidy", label: "记忆整理", owner: bot.ownerUserId, timeoutMs: 4 * 60_000, maxChars: 20_000 });
}
