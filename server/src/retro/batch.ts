// 整理一批：同一条任务的几个回合（加上它那几轮审查结论）一起送一次模型，归到事上。
//
// 送之前先筛：没内容的、例行的（「继续」「好的」，智能体也只应了一声）直接记 skipped，不花一次调用；
// 正文没读出来的记 unreadable，过一阵再读（读不到不等于没内容）。
// 剩下的按字数装批，装不下的留给下一批（不记账，下次照样还在「没整理」里）。
// 列给模型的事只是一部分（match.ts）：它说要接的那件不在里面时，按它给的词查一遍、补进来再问一次。
import { eq } from "drizzle-orm";
import { localDay } from "@navi/shared/retro";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { projects, tasks } from "../db/schema.js";
import { applyStepOutput, contextEvents, ledgerUnits, MAX_FOUND } from "./apply.js";
import { askJson, type RetroModel } from "./ask.js";
import { lookupEvents, projectIndex } from "./match.js";
import { stepPrompt } from "./prompts.js";
import { forgetTranscripts, isEmpty, isRoutine, readUnit, TranscriptReadError, type UnitContent } from "./transcript.js";
import type { RetroUnit } from "./units.js";
import { parseStepOutput, RetroOutputError } from "./validate.js";

export const BATCH_CHARS = 40_000;

const sizeOf = (content: UnitContent) =>
  content.you.join("").length + content.relayed.join("").length + content.agent.length + content.review.length;

export type BatchResult = { units: number; called: boolean; failed: string | null };

/**
 * 整理同一条任务的这几个单元（按时间先后给）。`history`：这批比相关的事的最近进展早（补历史）。
 * 模型没跑起来就原样抛（调用方退避，这批不记账）；输出两次不合格就记 failed、交回原因。
 */
export async function processBatch(model: RetroModel, units: readonly RetroUnit[], history: boolean): Promise<BatchResult> {
  if (!units.length) return { units: 0, called: false, failed: null };
  forgetTranscripts();
  const read = await Promise.all(units.map((unit) => readUnit(unit).then(
    (content) => ({ unit, content, error: null }),
    (error: unknown) => {
      if (!(error instanceof TranscriptReadError)) throw error;
      return { unit, content: null, error: error.message };
    },
  )));
  const unreadable = read.filter((r) => r.error);
  for (const r of unreadable) {
    console.warn(`[navi] 工作回顾：${r.unit.key} ${r.error}，过一阵再读`);
    await ledgerUnits(db, [r.unit], "unreadable", localDay, { note: r.error });
  }
  const contents = read.flatMap((r) => (r.content ? [r.content] : []));
  const routine = contents.filter((c) => isEmpty(c) || isRoutine(c));
  await ledgerUnits(db, routine.map((c) => c.unit), "skipped", localDay, { note: "例行回合，没送模型" });
  const rest = contents.filter((c) => !routine.includes(c));
  const picked: UnitContent[] = [];
  let size = 0;
  for (const content of rest) {
    if (picked.length && size + sizeOf(content) > BATCH_CHARS) break;
    picked.push(content);
    size += sizeOf(content);
  }
  if (!picked.length) return { units: routine.length + unreadable.length, called: false, failed: null };

  const { taskId, projectId } = picked[0]!.unit;
  const batch = picked.map((c) => c.unit);
  const [task, project] = await Promise.all([
    db.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, taskId)),
    db.select({ name: projects.name }).from(projects).where(eq(projects.id, projectId)),
  ]);
  const days = [...new Set(batch.map((unit) => localDay(unit.at)))];
  // 检索候选用的字面：这批说了什么（截一截，够比对就行）。
  const probe = picked.map((c) => [...c.you, ...c.relayed, c.agent, c.review].join("\n")).join("\n").slice(0, 8_000);
  const ask = async (lookedUp: string[] | null, found: readonly string[]) => {
    const { events, refs } = await contextEvents(projectId, taskId, days, { text: probe, found });
    const prompt = stepPrompt({
      projectName: project.at(0)?.name ?? projectId,
      taskTitle: task.at(0)?.title ?? taskId,
      contents: picked,
      events,
      day: localDay,
      history,
      lookedUp,
    });
    const answer = await askJson(model, prompt, (raw) => parseStepOutput(raw, new Set(refs.keys()), new Set(days), !lookedUp));
    return { answer, refs };
  };
  try {
    let { answer, refs } = await ask(null, []);
    if ("lookup" in answer) {
      // 模型说它要接的那件不在列表里：按它给的词把整个项目查一遍，补进候选再问一次（只给这一次）。
      const found = lookupEvents(await projectIndex(projectId), answer.lookup, MAX_FOUND).map((e) => e.row.key);
      ({ answer, refs } = await ask(answer.lookup, found));
    }
    if ("lookup" in answer) throw new RetroOutputError("补查之后又要求补查");
    const output = answer;
    const changed = await applyStepOutput({ projectId, taskId, units: batch, output, refs, day: localDay });
    if (changed.length) bus.publish({ type: "retro.updated", projectId });
    return { units: routine.length + unreadable.length + batch.length, called: true, failed: null };
  } catch (error) {
    if (!(error instanceof RetroOutputError)) throw error;
    console.warn(`[navi] 工作回顾：任务 ${taskId} 的 ${batch.length} 个回合整理放弃（${error.message}）`);
    await ledgerUnits(db, batch, "failed", localDay, { note: error.message.slice(0, 500) });
    return { units: routine.length + unreadable.length + batch.length, called: true, failed: error.message };
  }
}
