// 顾问那几条回归共用的台子：真的派发链（派审 → 结算 → 修复 / 顾问 / 续审），只把外部 CLI 换成按剧本说话的假事件流。
//
// 三个角色各用一种 CLI 类型，起跑时按类型认：审查者 qwen、顾问 opencode、执行者 gemini。每条任务一份剧本：审查者
// 每一轮报什么、顾问交什么卷、执行者那一轮做什么。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { releaseTmpDb } from "./tmp-db.js";

export const root = mkdtempSync(join(tmpdir(), "navi-advice-"));
process.env.NAVI_DB = join(root, "navi.db");
process.env.NAVI_RUNS_DIR = join(root, "runs");
delete process.env.NAVI_LAX_DONE;

const repo = join(root, "repo");
mkdirSync(repo, { recursive: true });
const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "pipe" });
git("init", "-q", "-b", "main");
writeFileSync(join(repo, "a.txt"), "a\n");
git("add", "."); git("commit", "-qm", "init");

const { ensureSchema, db } = await import("../src/db/index.js");
const { agents, freeReviewRounds, freeReviewRuns, projects, reviewAdvices, reviewAdvisors, reviewerProfiles, scheduledMessages, sessions, tasks } =
  await import("../src/db/schema.js");
const { createTasks } = await import("../src/task-store.js");
const { mountFreeWorkflowRoutes } = await import("../src/free-workflow-routes.js");
const { mountTaskQuestionRoutes } = await import("../src/task-question-routes.js");
const { mountReviewAdvisorRoutes } = await import("../src/advice/settings.js");
const { mountReviewerProfileRoutes } = await import("../src/reviewer-profiles.js");
const { reportFreeReviewConclusion, startFreeReview } = await import("../src/free-workflow.js");
const { freeReviewReportPath } = await import("../src/free-review-files.js");
const { reviewingRun } = await import("../src/free-review-round.js");
const { isTurnClaimed } = await import("../src/runs.js");
const { adviceHolds } = await import("../src/advice/store.js");
await import("../src/executors/index.js");
const { GenericCliExecutor } = await import("../src/executors/generic.js");

export { agents, db, freeReviewRounds, freeReviewRuns, reviewAdvices, reviewAdvisors, reviewerProfiles, scheduledMessages, sessions, tasks };

export const app = new Hono();
mountFreeWorkflowRoutes(app);
mountTaskQuestionRoutes(app);
mountReviewAdvisorRoutes(app);
mountReviewerProfileRoutes(app);

export type Turn = { taskId: string; who: "reviewer" | "advisor" | "executor"; prompt: string; call: (path: string, body: unknown) => Promise<{ status: number; body: any }> };
type Review = "pass" | { findings: string[]; recurs?: Record<string, string> };
export type Script = {
  reviews: Review[];
  /** 顾问那一轮：交卷，或者什么都不交。不写 = 不该被问到。 */
  advisor?: (turn: Turn, nth: number) => Promise<void>;
  executor?: (turn: Turn, nth: number) => Promise<void>;
  /** 执行者那一轮的输入回执；不写 = 收下。 */
  receipt?: (nth: number) => Promise<"accepted" | "refused" | "unknown">;
};
const scripts = new Map<string, Script>();
export const turns: Turn[] = [];
export const turnsOf = (taskId: string, who?: Turn["who"]) => turns.filter((turn) => turn.taskId === taskId && (!who || turn.who === who));

export async function post(path: string, body: unknown, env: Record<string, string | undefined> = {}) {
  const response = await app.request(path, {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json",
      ...(env.NAVI_TURN_TOKEN ? { "x-navi-turn-token": env.NAVI_TURN_TOKEN } : {}),
      ...(env.NAVI_DIRECTION_TOKEN ? { "x-navi-direction-token": env.NAVI_DIRECTION_TOKEN } : {}) },
  });
  return { status: response.status, body: await response.json() as any };
}

const reportText = (findings: string[]) => "## 结论\n\n**能不能验收**：不能。\n\n**必须修的问题**：\n\n"
  + findings.map((line, index) => `### ${index + 1}\n- 你会遇到：${line}\n- 为什么：机制。\n- 建议怎么修：修法。\n`).join("\n");

GenericCliExecutor.prototype.run = function (this: InstanceType<typeof GenericCliExecutor>, options) {
  const env = options.env ?? {};
  const taskId = env.NAVI_TASK_ID ?? "";
  const who = this.type === "qwen" ? "reviewer" : this.type === "opencode" ? "advisor" : "executor";
  const turn: Turn = { taskId, who, prompt: options.prompt, call: (path, body) => post(`/tasks/${taskId}${path}`, body, env) };
  turns.push(turn);
  let killed = () => {};
  const stopped = new Promise<"killed">((resolve) => { killed = () => resolve("killed"); });
  const act = async () => {
    const script = scripts.get(taskId)!;
    const nth = turnsOf(taskId, who).length;
    if (who === "reviewer") {
      const review = script.reviews[nth - 1];
      assert.ok(review, `${taskId}：剧本里没有第 ${nth} 轮审查`);
      const run = (await reviewingRun(taskId))!;
      const path = freeReviewReportPath(taskId, run.id, run.currentRound);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, review === "pass" ? "## 结论\n\n**能不能验收**：能。\n" : reportText(review.findings));
      await reportFreeReviewConclusion(taskId, review === "pass" ? "verified" : "verify_failed", review === "pass" ? {} : { recurs: review.recurs });
    } else if (who === "advisor") {
      assert.ok(script.advisor, `${taskId}：不该去问顾问`);
      await script.advisor(turn, nth);
    } else await script.executor?.(turn, nth);
  };
  return {
    sessionId: options.sessionId ?? `fake-${this.type}-${taskId}`,
    commandLine: "fake", kill: () => killed(),
    ...(who === "executor" && scripts.get(taskId)?.receipt ? { inputAccepted: scripts.get(taskId)!.receipt!(turnsOf(taskId, who).length) } : {}),
    events: (async function* () {
      let failure: unknown = null;
      const how = await Promise.race([act().catch((error) => { failure = error; }), stopped]);
      if (failure) console.error(`[剧本出错] ${taskId} ${who}:`, failure);
      if (failure) yield { kind: "error" as const, message: failure instanceof Error ? failure.message : String(failure) };
      yield { kind: "text" as const, text: "说完了。" };
      yield { kind: "done" as const, exitStatus: how === "killed" ? 143 : failure ? 1 : 0 };
    })(),
  } as ReturnType<InstanceType<typeof GenericCliExecutor>["run"]>;
};

await ensureSchema();
const at = new Date(Date.now() - 60_000).toISOString();
await db.insert(projects).values({ id: "p", name: "advice", repoPath: repo, createdAt: at });
await db.insert(reviewerProfiles).values({ id: "reviewer", name: "审查者", agentType: "qwen", executorId: null, createdAt: at, updatedAt: at });

export const useAdvisor = async (on: boolean) => {
  const response = on
    ? await app.request("/review-advisor", { method: "PUT", body: JSON.stringify({ agentType: "opencode", model: null, reasoningEffort: null }), headers: { "content-type": "application/json" } })
    : await app.request("/review-advisor", { method: "DELETE" });
  assert.equal(response.status, 200);
};

export async function seed(id: string, script: Script) {
  scripts.set(id, script);
  await createTasks([{
    id, projectId: "p", title: id, body: "把任务做出来的成品摆给我看", mode: "single", status: "done", agentType: "gemini",
    autoTitle: false, workflowMode: "free", useWorktree: false, createdAt: at, updatedAt: at,
  }]);
  await db.insert(sessions).values({ id: `${id}-exec`, taskId: id, role: "single", agentType: "gemini", executor: "gemini",
    startedAt: at, turnStartedAt: at, endedAt: at, cwd: repo });
  mkdirSync(join(root, "runs", id), { recursive: true });
  writeFileSync(join(root, "runs", id, `${id}-exec.md`), "做完了\n");
}

export const review = (id: string, retryLimit = 3, reviewerId = "reviewer") =>
  startFreeReview(id, { reviewerId, checkMode: "logic", retryLimit } as Parameters<typeof startFreeReview>[1], { holdTurn: true });

export const task = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id))).at(0)!;
export const advices = async (id: string) => db.select().from(reviewAdvices).where(eq(reviewAdvices.taskId, id)).orderBy(reviewAdvices.createdAt);
export const state = async (id: string) => (await (await app.request(`/tasks/${id}/free-workflow`)).json()) as import("@navi/shared").FreeWorkflowState;

/** 等这条任务彻底安静：没有回合、没在审、顾问不占着，而且这样持续了一会儿。 */
export async function settle(id: string, what = "安静下来") {
  const deadline = Date.now() + 30_000;
  let quiet = 0;
  while (Date.now() < deadline) {
    const row = await task(id);
    const busy = isTurnClaimed(id) || row.status === "running" || row.status === "queued" || !!await reviewingRun(id) || await adviceHolds(id);
    quiet = busy ? 0 : quiet + 1;
    if (quiet >= 8) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${id}：等不到它${what}；回合 ${turnsOf(id).map((turn) => turn.who).join(" → ")}`);
}

export const timeline = (id: string) => readdirSync(join(root, "runs", id)).filter((name) => name.endsWith(".md"))
  .map((name) => readFileSync(join(root, "runs", id, name), "utf8")).join("\n");

/** 顾问的一份卷子；`patch` 改掉要改的。 */
export const paper = (patch: Record<string, unknown> = {}) => ({
  need: "点开就能看到这条任务做出来的成品", unrequested: "没有", dissolve: "不能，用户要的就是这个", conclusion: "incomplete",
  basis: "报告里的问题两处都有，只改了一处", next: "两处一起改", sites: ["列表那一处", "详情那一处"], userImpact: [], summary: "方向没错，漏了一处一样的地方。", ...patch,
});
export const question = () => ({
  summary: "成品要不要保证每一份都认得准是谁做的。",
  choices: [
    { label: "只列任务交付时点名的成品", sees: "打开面板就是这条任务交出来的那几份", loses: "没点名的草稿不会出现在这里" },
    { label: "继续把每一份都认准", sees: "草稿也会列出来，并标出是哪条任务做的", loses: "还要再等几天，个别文件可能仍然认不出来" },
    { label: "先这样", sees: "面板和现在一样，马上能用", loses: "偶尔会看到别的任务的文件", stop: true },
  ],
  recommended: 1, recommendReason: "你要看的是成品，不是草稿",
});

export async function finish(failure: unknown, ok: string): Promise<never> {
  await releaseTmpDb().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
  if (failure) { console.error(failure); process.exit(1); }
  console.log(ok);
  process.exit(0);
}
