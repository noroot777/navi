// 交给顾问的材料：问的那一刻截一份快照，落在 runs/<任务>/advice/<记录>/ 下，提示词里只给路径。
//
// 分四份，前两份是主料：
//   requirements.md  用户的原始需求和之后说过的每一句原话 —— 顾问先要答的是「用户真正想要什么」，这一份排最前；
//   rounds.md        每一轮审查报了什么、之间改了哪些提交、哪几条是反复出现的那个问题、驳回和裁定；
//   related.md       承接来源上的前几条任务（同一件事常常跨几条任务反复），各自的需求、用户原话和收场；
//   changes.md       这条任务此刻改了什么（清单在前，diff 在后，有大小上限）。
// 审查报告、对话记录这些原件不拷，给路径。读不到的都在文件里如实写明，不当成「没有」。
//
// 用完就删（`dropMaterials`）：里面抄着用户的原话，留着就成了「删除消息」够不着的第二份；结论本身在库里。
import { isExecutorSession } from "../session-role.js";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { and, asc, desc, eq, inArray, or } from "drizzle-orm";
import { db } from "../db/index.js";
import { freeReviewRounds, freeReviewRuns, projects, sessions, tasks } from "../db/schema.js";
import { execFileText } from "../exec.js";
import { freeReviewReportPath, readFreeReviewReport } from "../free-review-files.js";
import { expandHome } from "../git.js";
import { RUNS_DIR } from "../paths.js";
import { extractReportFindings } from "../review-history.js";
import { lineageSteps, recurrenceKey, taskLineageRounds, type LineageStep } from "../review-recurrence.js";
import { CHANGE_SCOPE_FAILURE_TEXT, taskChangeScope } from "../task-change-scope.js";
import { readableRunPath, sessionTranscriptPath } from "../transcript.js";
import { userDirectivesFor } from "../user-directives.js";

type TaskRow = typeof tasks.$inferSelect;
export type AdviceMaterials = { dir: string; files: { path: string; what: string }[] };

const DIFF_CAP = 600_000;
const RELATED_LIMIT = 6;
const RELATED_BODY_CAP = 3_000;

export const materialsDir = (taskId: string, adviceId: string) => join(RUNS_DIR, taskId, "advice", adviceId);

export async function dropMaterials(taskId: string, adviceId: string): Promise<void> {
  await rm(materialsDir(taskId, adviceId), { recursive: true, force: true })
    .catch((error) => console.error(`[navi] 顾问的材料没删掉 task=${taskId}:`, error));
}

const git = (repo: string, args: string[]) => execFileText("git", ["-C", repo, ...args], { maxBuffer: 64 * 1024 * 1024, timeoutMs: 60_000 })
  .then((result) => result.stdout);

async function repoOf(task: TaskRow): Promise<string | null> {
  const project = (await db.select({ repoPath: projects.repoPath }).from(projects).where(eq(projects.id, task.projectId))).at(0);
  return project?.repoPath ? expandHome(project.repoPath) : null;
}

const capped = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit)}\n…（后面还有 ${text.length - limit} 字，没有收进来）` : text;

/** 这条任务上除了顾问自己之外的对话记录（执行者每次怎么修的、怎么想的在里面）。 */
export async function transcriptsOf(taskId: string): Promise<string[]> {
  const rows = await db.select({ id: sessions.id, agentType: sessions.agentType, role: sessions.role }).from(sessions)
    .where(eq(sessions.taskId, taskId)).orderBy(asc(sessions.startedAt));
  return rows.filter((row) => isExecutorSession(row) || row.role === "reviewer").map((row) => ({ ...row, path: readableRunPath(sessionTranscriptPath(taskId, row.id)) }))
    .filter((row) => existsSync(row.path)).map((row) => `${row.role === "reviewer" ? "审查者" : "执行者"} ${row.agentType}：${row.path}`);
}

async function requirementsText(task: TaskRow, userNote: string | null): Promise<string> {
  const later = await userDirectivesFor(task.id);
  return `# 用户的原始需求\n\n标题：${task.title || "（没有标题）"}\n\n${task.body?.trim() || "（正文是空的）"}\n\n`
    + `# 任务开始之后用户说过的话（越晚的越能说明现在想要什么）\n\n${later.trim() || "（没有追加过）"}\n`
    + (userNote ? `\n# 用户这次请你看方向时写的话\n\n${userNote}\n` : "");
}

/** 相邻两轮之间改了什么：提交清单 + 动了哪些文件。同一版、版本读不到都照实说。 */
async function changesBetween(repo: string | null, from: string | null, to: string | null): Promise<string> {
  if (!repo || !from || !to) return "（这两轮缺一个审查时的版本，看不出中间改了什么）";
  if (from === to) return "（两轮审的是同一个提交，中间没有新提交）";
  try {
    const [log, stat] = await Promise.all([
      git(repo, ["log", "--no-merges", "-n", "40", "--format=- %h %s", `${from}..${to}`]),
      git(repo, ["diff", "--stat=160", from, to]),
    ]);
    return `提交：\n${log.trim() || "（没有新提交）"}\n\n动到的文件（两版之差；期间合过主分支的话也包括主分支带来的）：\n${capped(stat.trimEnd(), 4_000)}`;
  } catch (error) {
    return `（读不到这两版之间的改动：${error instanceof Error ? error.message.split("\n")[0] : String(error)}）`;
  }
}

async function roundsText(task: TaskRow, repo: string | null, focus: readonly string[]): Promise<string> {
  const ordered = await taskLineageRounds(task.id);
  if (!ordered.length) return "# 审查经过\n\n（这条任务还没有审查过）\n";
  const rows = new Map((await db.select({ run: freeReviewRuns, round: freeReviewRounds }).from(freeReviewRounds)
    .innerJoin(freeReviewRuns, eq(freeReviewRuns.id, freeReviewRounds.runId)).where(eq(freeReviewRuns.taskId, task.id)))
    .map((row) => [recurrenceKey(row.run.id, row.round.round), row]));
  const steps = lineageSteps(ordered);
  const focused = (key: string, refBase: string, finding: number): LineageStep | { root: string; length: 1 } | null => {
    const step = steps.get(key)?.find((item) => item.finding === finding);
    if (step) return focus.length && !focus.includes(step.root) ? null : step;
    const ref = `${refBase}.${finding}`;
    return focus.includes(ref) ? { root: ref, length: 1 } : null;
  };
  const out = ["# 审查经过（按时间）\n",
    focus.length ? "标了「反复」的就是这次要你看的那个问题：审查者声明后一轮那条是前一轮那条的复发。\n" : ""];
  let previous: string | null = null;
  let shown = 0;
  for (const item of ordered) {
    const row = rows.get(item.key);
    if (!row) continue;
    const { run, round } = row;
    if (shown++) out.push(`### 上一轮到这一轮之间怎么改的\n\n${await changesBetween(repo, previous, round.reviewedCommit)}\n`);
    previous = round.reviewedCommit ?? previous;
    const report = readFreeReviewReport(task.id, run.id, round.round);
    const findings = extractReportFindings(report);
    out.push(`## 第 ${shown} 次审查（${run.reviewerName}，${round.endedAt ?? round.startedAt}）：`
      + (round.conclusion === "verified" ? "通过" : round.conclusion === "verify_failed" ? "未通过" : "没有结论") + "\n");
    out.push(report.trim() ? `完整报告：${freeReviewReportPath(task.id, run.id, round.round)}\n` : "（报告读不到）\n");
    findings.forEach((text, index) => {
      const mark = focused(item.key, item.refBase, index + 1);
      out.push(`${index + 1}. ${mark ? `【反复，第 ${mark.length} 次】` : ""}${text}`);
    });
    if (round.disputeReason || round.disputeDeferReason) {
      out.push(`\n执行者驳回了这一轮：${round.disputeSummary ?? ""}\n`
        + (round.disputeReason ? `它认为不成立的：\n${capped(round.disputeReason, 6_000)}\n` : "")
        + (round.disputeDeferReason ? `它认可、但认为不属于本任务的：\n${capped(round.disputeDeferReason, 6_000)}\n` : "")
        + `裁定：${round.disputeResolution ?? "还没有"}${round.disputeResolutionNote ? `；裁定时写的要点：${round.disputeResolutionNote}` : ""}`);
    }
    out.push("");
  }
  const logs = await transcriptsOf(task.id);
  if (logs.length) out.push(`# 原始对话记录（每次怎么修的、当时怎么想的，要细看再翻，不用整份读）\n\n${logs.map((line) => `- ${line}`).join("\n")}\n`);
  return out.join("\n");
}

/** 承接来源：派生自谁、从谁的代码开工、正文里点名的任务，一层层往上；只收同一个项目、同一个归属人的。 */
async function relatedTasks(task: TaskRow): Promise<TaskRow[]> {
  const found = new Map<string, TaskRow>();
  let frontier: TaskRow[] = [task];
  while (frontier.length && found.size < RELATED_LIMIT) {
    const ids = [...new Set(frontier.flatMap((row) => [
      row.originTaskId, row.baseTaskId, ...(row.body ?? "").matchAll(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{12}(?![A-Za-z0-9_-])/g),
    ].map((value) => typeof value === "string" ? value : value?.[0]).filter((value): value is string => !!value)))]
      .filter((value) => value !== task.id && !found.has(value));
    if (!ids.length) break;
    const rows = (await db.select().from(tasks).where(and(eq(tasks.projectId, task.projectId), inArray(tasks.id, ids))))
      .filter((row) => (row.ownerUserId ?? null) === (task.ownerUserId ?? null));
    for (const row of rows) if (found.size < RELATED_LIMIT) found.set(row.id, row);
    frontier = rows;
  }
  return [...found.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

async function relatedText(task: TaskRow): Promise<string> {
  const rows = await relatedTasks(task);
  if (!rows.length) return "";
  const parts = await Promise.all(rows.map(async (row) => {
    const reviews = await db.select({ runId: freeReviewRounds.runId, round: freeReviewRounds.round, conclusion: freeReviewRounds.conclusion })
      .from(freeReviewRounds).innerJoin(freeReviewRuns, eq(freeReviewRuns.id, freeReviewRounds.runId))
      .where(and(eq(freeReviewRuns.taskId, row.id), or(eq(freeReviewRounds.conclusion, "verified"), eq(freeReviewRounds.conclusion, "verify_failed"))))
      .orderBy(desc(freeReviewRounds.startedAt));
    const last = reviews[0];
    const findings = last?.conclusion === "verify_failed" ? extractReportFindings(readFreeReviewReport(row.id, last.runId, last.round)) : [];
    const later = await userDirectivesFor(row.id);
    return `# ${row.title || row.id}（任务 ${row.id}，${row.createdAt}）\n\n## 需求\n\n${capped(row.body?.trim() || "（空）", RELATED_BODY_CAP)}\n\n`
      + (later.trim() ? `## 之后用户说过的话\n\n${later.trim()}\n\n` : "")
      + `## 收场\n\n任务状态 ${row.status}${row.stage ? ` / ${row.stage}` : ""}；审过 ${reviews.length} 轮`
      + (last ? `，最后一轮${last.conclusion === "verified" ? "通过" : "未通过"}：${freeReviewReportPath(row.id, last.runId, last.round)}` : "")
      + (findings.length ? `\n最后一轮还报着的：\n${findings.map((text) => `- ${text}`).join("\n")}` : "") + "\n";
  }));
  return `这几条任务和本任务有承接关系（派生来源、开工起点或正文里点了名），按时间排。\n\n${parts.join("\n")}`;
}

async function changesText(task: TaskRow, repo: string | null): Promise<string> {
  if (!repo) return "（项目没有仓库路径，读不到改动）\n";
  const scope = await taskChangeScope(repo, task);
  if (!scope.ok) return `（读不到这条任务的改动：${CHANGE_SCOPE_FAILURE_TEXT[scope.reason]}。直接看工作目录）\n`;
  try {
    const [log, stat, diff] = await Promise.all([
      git(repo, ["log", "--no-merges", "-n", "80", "--format=- %h %cI %s", scope.head, "--not", ...scope.exclude]),
      git(repo, ["diff", "--stat=160", scope.base, scope.head]),
      git(repo, ["diff", scope.base, scope.head]),
    ]);
    return `# 这条任务的提交（新的在前）\n\n${log.trim() || "（还没有提交）"}\n\n# 动到的文件\n\n${stat.trimEnd() || "（没有）"}\n\n`
      + `# 完整改动\n\n\`\`\`diff\n${capped(diff, DIFF_CAP)}\n\`\`\`\n`;
  } catch (error) {
    return `（读改动时出错：${error instanceof Error ? error.message.split("\n")[0] : String(error)}。直接看工作目录）\n`;
  }
}

/** 截一份材料。写不下来就抛：没有材料的顾问只会瞎猜，不如这一次不问。 */
export async function snapshotMaterials(task: TaskRow, advice: { id: string; lineages: readonly string[]; userNote: string | null }): Promise<AdviceMaterials> {
  const dir = materialsDir(task.id, advice.id);
  const repo = await repoOf(task);
  const [requirements, rounds, related, changes] = await Promise.all([
    requirementsText(task, advice.userNote), roundsText(task, repo, advice.lineages), relatedText(task), changesText(task, repo),
  ]);
  await mkdir(dir, { recursive: true });
  const files: AdviceMaterials["files"] = [];
  const put = async (name: string, what: string, text: string) => {
    const path = join(dir, name);
    await writeFile(path, text);
    files.push({ path, what });
  };
  await put("requirements.md", "用户的原始需求，和之后说过的每一句原话", requirements);
  await put("rounds.md", "每一轮审查报了什么、之间怎么改的、驳回与裁定", rounds);
  if (related) await put("related.md", "有承接关系的前几条任务：需求、用户原话、收场", related);
  await put("changes.md", "这条任务此刻的全部改动", changes);
  return { dir, files };
}
