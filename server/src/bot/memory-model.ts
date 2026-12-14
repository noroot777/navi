// 记忆这边要模型判断的两件事共用的跑法：快满时整理（memory-tidy.ts）和新增前的近义核对（memory-similar.ts）。
// 都用 Bot 自己的执行器（对话任务上那几列），一次性、不带工具（toolless-cli.ts：起跑层关进沙箱、不注入 navi MCP）。
// 测试换成假的（configureMemoryModel），不花真模型。
import type { AgentType } from "@navi/shared";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { tasks } from "../db/schema.js";
import { resolveExecutorFor } from "../executors/index.js";
import { runToollessCli } from "../toolless-cli.js";
import type { BotRow } from "./registry.js";

export type MemoryModelJob = "tidy" | "similar";
export type MemoryModel = (prompt: string, bot: BotRow, job: MemoryModelJob) => Promise<string>;

const JOBS: Record<MemoryModelJob, { kind: string; label: string; timeoutMs: number; maxChars: number }> = {
  tidy: { kind: "bot-memory-tidy", label: "记忆整理", timeoutMs: 4 * 60_000, maxChars: 20_000 },
  similar: { kind: "bot-memory-similar", label: "记忆近义核对", timeoutMs: 90_000, maxChars: 4_000 },
};

let override: MemoryModel | null = null;
/** 换掉模型（测试用假的；传 null 恢复成 Bot 自己的 CLI 执行器）。 */
export function configureMemoryModel(model: MemoryModel | null): void {
  override = model;
}

export function runMemoryModel(prompt: string, bot: BotRow, job: MemoryModelJob): Promise<string> {
  return (override ?? cliMemoryModel)(prompt, bot, job);
}

async function cliMemoryModel(prompt: string, bot: BotRow, job: MemoryModelJob): Promise<string> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, bot.taskId));
  const executor = await resolveExecutorFor({
    executorId: task?.executorId ?? null,
    type: (task?.agentType as AgentType | null) ?? "claude",
    model: task?.model ?? null,
    reasoningEffort: task?.reasoningEffort ?? null,
    owner: bot.ownerUserId,
  });
  return runToollessCli(executor, prompt, { ...JOBS[job], owner: bot.ownerUserId });
}

/** 从模型的话里取出那一个 JSON 对象：容忍代码围栏和前后的零星文字。取不出给 null。 */
export function jsonObjectIn(said: string): Record<string, unknown> | null {
  const start = said.indexOf("{");
  const end = said.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(said.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
