// Bot 的服务端地基（docs/bots.md §1、§2、§8）。
//
// 钉的是这几件事，一律走真 Request 打进 `authGate → resourceGate → botWriteGate → personalWriteGate → 路由`：
//   ① 增删改查：建出家目录 + 隐藏项目 + 一条停在 done 的对话任务；名字 / 人设 / 执行器校验；删掉三样一起走、
//      派出去的任务留着；
//   ② 隐藏：项目列表、任务列表、搜索、分组都看不见它；对话任务删不掉、归档不了，隐藏项目改不了删不了；
//   ③ Bot 的回合凭证：只看得见它勾的项目（自用模式下也收窄，事件流同样），写一律 403，只有自己对话上的
//      回合动作放行；托管服务在创建层就拒（哨兵套了沙箱可以挂，见 test-bot-monitor.ts）；隐藏项目里不能另建任务；
//   ④ 多人模式：Bot 私有（别人当不存在，实例管理员也一样 —— 单条、批量、事件流同一份判据），可见项目以
//      主人的成员表为上限；转多人时存量 Bot 跟着认领；
//   ⑤ 回合：每一轮都按续聊结算；读写沙箱的参数与设置（读是白名单，目录重叠按更具体的说了算；收回下一轮生效）；
//      换执行器下一轮生效；没接沙箱的执行器拒；
//   ⑥ Bot 派的活不跟 Bot 自己的执行器走；暂停按住自动唤醒，用户自己说话照常。
// 沙箱本身（真 CLI 里写不出家目录、读不到看不见的项目）靠的是执行器自己，这里只钉我们交给它们的参数（agy 那份在 test-agy-confine.ts）。
//
// 跑法（自带临时库）：
//   npm -w server run test:bots
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { requireTmpDb, releaseTmpDb } from "./tmp-db.js";

const stage = mkdtempSync(join(tmpdir(), "navi-bots-"));
process.env.NAVI_DB ||= join(stage, "bots.db");
process.env.NAVI_BOTS_DIR = join(stage, "bots");
requireTmpDb("test-bots");

const { db, ensureSchema } = await import("../src/db/index.js");
const { bots, projects, tasks } = await import("../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const mode = await import("../src/auth/mode.js");
const store = await import("../src/auth/store.js");
const visibility = await import("../src/auth/visibility.js");
const { Hono } = await import("hono");
const { authGate } = await import("../src/auth/middleware.js");
const { resourceGate } = await import("../src/auth/resource-gate.js");
const { personalWriteGate } = await import("../src/auth/personal-gate.js");
const { botWriteGate, BOT_READ_ONLY } = await import("../src/bot/gate.js");
const { botTurnFrame } = await import("../src/bot/turn.js");
const { botAgentRefusal, botById, BOT_AGENT_REFUSAL, BOT_PROJECT_TASK_REFUSAL, BOT_SERVICE_REFUSAL } = await import("../src/bot/registry.js");
const { makeEventFilter } = await import("../src/auth/event-filter.js");
const { claimExistingDataFor } = await import("../src/auth/conversion.js");
const { createTasks } = await import("../src/task-store.js");
const { startDevelopmentService } = await import("../src/task-runtime-service.js");
const { taskHoldOf } = await import("../src/task-hold.js");
const { freezeFacts } = await import("../src/turn-freeze.js");
const { botAutoWake } = await import("../src/pending-verdict.js");
const { deliveryVerdictOf } = await import("../src/pending-delivery-facts.js");
const { pendingMessageRow } = await import("../src/pending-messages.js");
const { turnFollowUpFrom } = await import("../src/follow-up-held.js");
const { withDispatchDefaults } = await import("../src/task-dispatch.js");
const confine = await import("../src/executors/write-confine.js");
const { BOTS_DIR, DATA_DIR, RUNS_DIR, UPLOADS_DIR } = await import("../src/paths.js");
const { api } = await import("../src/routes.js");

await ensureSchema();
await mode.setInstanceMode("single", stage);
assert.equal(BOTS_DIR, join(stage, "bots"), "测试必须把家目录放进临时目录");

const at = new Date().toISOString();
const repoA = join(stage, "repo-a");
const repoB = join(stage, "repo-b");
mkdirSync(repoA, { recursive: true });
mkdirSync(repoB, { recursive: true });
await db.insert(projects).values([
  { id: "p-a", name: "alpha", repoPath: repoA, apiKeys: null, workflowId: null, createdAt: at },
  { id: "p-b", name: "beta", repoPath: repoB, apiKeys: null, workflowId: null, createdAt: at },
] as never);
const task = (over: Record<string, unknown>) => ({
  id: "", projectId: "", title: "", body: "", status: "done", createdAt: at, updatedAt: at, ...over,
});
await db.insert(tasks).values([
  task({ id: "t-a", projectId: "p-a", title: "alpha 里的 zebra 任务" }),
  task({ id: "t-b", projectId: "p-b", title: "beta 里的 zebra 任务" }),
] as never);

const app = new Hono();
app.use("*", authGate());
app.use("/api/*", resourceGate());
app.use("/api/*", botWriteGate());
app.use("/api/*", personalWriteGate());
app.route("/api", api);

type Reply = { status: number; body: Record<string, unknown>; list: Record<string, unknown>[]; text: string };
const call = async (path: string, method: string, headers: Record<string, string> = {}, body?: unknown): Promise<Reply> => {
  const res = await app.fetch(new Request(`http://127.0.0.1:4317${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const text = await res.text();
  let parsed: unknown = {};
  try { parsed = JSON.parse(text); } catch { /* 不是 JSON 就看 text */ }
  return {
    status: res.status,
    body: Array.isArray(parsed) ? {} : (parsed as Record<string, unknown>),
    list: Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [],
    text,
  };
};
/** 让 Bot 的对话进入一个回合，拿到它的回合凭证（MCP 给每个 HTTP 调用附的那两个头）。 */
const asBot = async (taskId: string, token: string) => {
  await db.update(tasks).set({ status: "running", activeTurnToken: token }).where(eq(tasks.id, taskId));
  return { "x-navi-source-task-id": taskId, "x-navi-turn-token": token };
};
const endTurn = (taskId: string) => db.update(tasks).set({ status: "done", activeTurnToken: null }).where(eq(tasks.id, taskId));
const ids = (reply: Reply) => reply.list.map((row) => String(row.id));
type FilterActor = Parameters<typeof makeEventFilter>[0];
/** 这个身份的事件流收不收得到这条任务上的事件。 */
const streams = async (actor: FilterActor, taskId: string) => {
  const filter = makeEventFilter(actor);
  await filter.refresh();
  // 归属缓存头一次没命中时先不推、后台补齐（event-filter.ts）：先问一次、等它补上再问。
  filter.allow({ type: "task.actions.stale", taskId });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const allowed = filter.allow({ type: "task.actions.stale", taskId });
  filter.stop();
  return allowed;
};

// ── ① 新建：三样一起落下 ─────────────────────────────────────────────────
for (const [input, why] of [
  [{ name: "  " }, "名字不能空"],
  [{ name: "x".repeat(41) }, "名字限 40 字"],
  [{ name: "ok", persona: "x".repeat(801) }, "人设限 800 字"],
  [{ name: "ok", executor: { agentType: "gemini" } }, "Bot 只能用接好沙箱的执行器"],
  [{ name: "ok", avatar: { kind: "upload", file: "nope.png" } }, "上传头像得真存在"],
] as const) {
  const reply = await call("/api/bots", "POST", {}, input);
  assert.equal(reply.status, 400, `${why}：${reply.text}`);
}
assert.equal((await db.select().from(bots)).length, 0, "校验不过不该留下半个 Bot");
assert.equal(existsSync(BOTS_DIR) ? (await import("node:fs")).readdirSync(BOTS_DIR).length : 0, 0, "校验不过不该留下家目录");

const created = await call("/api/bots", "POST", {}, {
  name: "小助手", persona: "说话简短。", executor: { agentType: "claude", model: "haiku" },
  visibleProjectIds: ["p-a", "p-ghost"],
});
assert.equal(created.status, 201, created.text);
const bot = created.body as { id: string; taskId: string; homeDir: string; avatar: { kind: string; seed?: string } };
const botRow = (await botById(bot.id))!;
assert.ok(existsSync(bot.homeDir) && bot.homeDir.startsWith(BOTS_DIR), `家目录要建在 BOTS_DIR 下：${bot.homeDir}`);
assert.equal(bot.avatar.kind, "seed", "不给头像就生成一个");
assert.equal(bot.avatar.seed?.length, 10);
assert.deepEqual(created.body.visibleProjectIds, ["p-a"], "不存在的项目 id 摘掉");
assert.deepEqual(created.body.executor, { agentType: "claude", executorId: null, model: "haiku", reasoningEffort: null });
const project = (await db.select().from(projects).where(eq(projects.id, botRow.projectId)))[0]!;
assert.equal(project.botId, bot.id);
assert.equal(project.repoPath, bot.homeDir, "隐藏项目的仓库路径就是家目录");
assert.equal(project.useWorktreeDefault, false);
const conversation = (await db.select().from(tasks).where(eq(tasks.id, bot.taskId)))[0]!;
assert.equal(conversation.projectId, botRow.projectId);
assert.equal(conversation.status, "done", "对话一直停在 done");
assert.equal(conversation.useWorktree, false);
assert.equal(conversation.agentType, "claude");

const seeds = await call("/api/bots/avatar-seeds?count=5", "GET");
assert.equal((seeds.body.seeds as string[]).length, 5, seeds.text);
assert.deepEqual(ids(await call("/api/bots", "GET")), [bot.id]);

// ── ② 隐藏：哪个列表面都看不见它 ─────────────────────────────────────────
{
  assert.deepEqual(ids(await call("/api/projects", "GET")).sort(), ["p-a", "p-b"], "项目列表不含隐藏项目");
  const listed = await call("/api/tasks", "GET");
  assert.equal(ids(listed).includes(bot.taskId), false, `任务列表不含对话：${listed.text}`);
  assert.ok(ids(listed).includes("t-a"));
  const search = await call(`/api/search?q=${encodeURIComponent("小助手")}&type=tasks`, "GET");
  assert.equal(search.list.some((hit) => hit.id === bot.taskId), false, `搜索搜不到对话：${search.text}`);
  const groups = await call("/api/groups", "GET");
  assert.equal(groups.list.some((row) => row.projectId === botRow.projectId), false, groups.text);
  // 按路径找不回隐藏项目，也不能拿家目录（及里面的目录）另登记一个普通项目。
  for (const repoPath of [bot.homeDir, join(bot.homeDir, "notes")]) {
    const resolved = await call("/api/projects/resolve", "POST", {}, { repoPath });
    assert.equal(resolved.status, 403, `家目录不能登记成项目：${resolved.text}`);
    assert.equal((await call("/api/projects", "POST", {}, { name: "x", repoPath })).status, 403);
  }
  assert.equal((await call("/api/projects/p-a", "PATCH", {}, { repoPath: bot.homeDir })).status, 403, "也不能把别的项目挪进去");

  // 主人自己按 id 打开对话照常。
  const detail = await call(`/api/tasks/${bot.taskId}`, "GET");
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.body.botId, bot.id, "对话任务带 botId，前端据此不进任务模式");

  // 对话和隐藏项目只能跟着 Bot 一起删。
  assert.equal((await call(`/api/tasks/${bot.taskId}`, "DELETE")).status, 409);
  assert.equal((await call(`/api/tasks/${bot.taskId}/archive`, "POST", {}, {})).status, 409);
  assert.equal((await call(`/api/projects/${botRow.projectId}`, "DELETE")).status, 409);
  assert.equal((await call(`/api/projects/${botRow.projectId}`, "PATCH", {}, { name: "x" })).status, 409);
  assert.equal((await call(`/api/tasks/${bot.taskId}`, "PATCH", {}, { agentType: "gemini" })).status, 400, "对话任务不能改成别的执行器");
  assert.equal((await call(`/api/tasks/${bot.taskId}`, "PATCH", {}, { status: "backlog" })).status, 409, "对话的状态由 Navi 管");

  // 隐藏项目里只有对话这一条：接口早拒，共同写入层再守一道（别的建任务入口漏了也建不进去）。
  const extra = await call("/api/tasks", "POST", {}, { projectId: botRow.projectId, title: "多一条", autoRun: false });
  assert.equal(extra.status, 409, `隐藏项目里不能另建任务：${extra.text}`);
  await assert.rejects(createTasks([{ ...task({ id: "t-sneak", projectId: botRow.projectId }), mode: "single" } as never]),
    new RegExp(BOT_PROJECT_TASK_REFUSAL.slice(0, 12)));
  assert.equal((await db.select().from(tasks).where(eq(tasks.projectId, botRow.projectId))).length, 1);
}

// ── ③ Bot 的回合凭证：自用模式下也只看得见勾的项目，只读 ─────────────────
{
  const AS_BOT = await asBot(bot.taskId, "turn-bot");
  assert.deepEqual(ids(await call("/api/projects", "GET", AS_BOT)), ["p-a"], "只看得见勾的项目");
  assert.equal((await call("/api/tasks/t-a", "GET", AS_BOT)).status, 200);
  const hidden = await call("/api/tasks/t-b", "GET", AS_BOT);
  assert.equal(hidden.status, 404, `没勾的项目里的任务当不存在：${hidden.text}`);
  assert.equal(hidden.text.includes("beta"), false);
  const listed = ids(await call("/api/tasks", "GET", AS_BOT));
  assert.ok(listed.includes("t-a") && !listed.includes("t-b"), `任务列表也收窄：${listed}`);
  const search = await call("/api/search?q=zebra&type=tasks", "GET", AS_BOT);
  assert.deepEqual(search.list.map((hit) => hit.id), ["t-a"], `搜索只搜勾的项目：${search.text}`);
  assert.equal((await call(`/api/tasks/${bot.taskId}`, "GET", AS_BOT)).status, 200, "看得见自己的对话");
  // 事件流同一份判据（自用模式下也收窄）。
  const botActor: FilterActor = { kind: "agent", userId: null, role: "member", taskId: bot.taskId, name: "bot" };
  assert.equal(await streams(botActor, "t-a"), true);
  assert.equal(await streams(botActor, "t-b"), false, "没勾的项目的事件不推给 Bot");

  for (const [path, method, body] of [
    ["/api/tasks/t-a", "PATCH", { title: "改掉" }],
    ["/api/tasks/t-a/archive", "POST", {}],
    ["/api/tasks/t-a/accept", "POST", {}],
    ["/api/tasks", "POST", { projectId: "p-a", title: "偷偷建一条" }],
    ["/api/projects", "POST", { name: "x", repoPath: repoB }],
    [`/api/tasks/${bot.taskId}`, "PATCH", { title: "改自己" }],
    [`/api/bots/${bot.id}`, "PATCH", { name: "改自己" }],
    // 别的任务上的哨兵不行；托管服务不在 Bot 的沙箱里，自己对话上也不行。
    ["/api/tasks/t-a/monitors", "POST", { command: "touch x" }],
    [`/api/tasks/${bot.taskId}/runtime/service`, "POST", { command: "touch x" }],
  ] as const) {
    const reply = await call(path, method, AS_BOT, body);
    assert.equal(reply.status, 403, `${method} ${path} 必须 403：${reply.text}`);
    assert.equal(reply.body.error, BOT_READ_ONLY);
  }
  // 自己对话上的回合动作放行（结果由路由按状态定，闸不拦）。
  const own = await call(`/api/tasks/${bot.taskId}/complete`, "POST", AS_BOT, {});
  assert.notEqual(own.body.error, BOT_READ_ONLY, `自己的交卷不该被只读闸拦：${own.text}`);
  // 不带续跑指令的检查点由路由自己拒（400），只验闸放行；挂哨兵在 test-bot-monitor.ts。
  const ownPause = await call(`/api/tasks/${bot.taskId}/pause`, "POST", AS_BOT, {});
  assert.notEqual(ownPause.body.error, BOT_READ_ONLY, `自己的检查点不该被只读闸拦：${ownPause.text}`);
  assert.notEqual((await call(`/api/bots/${bot.id}`, "GET", AS_BOT)).status, 200, "回合凭证不是主人本人");
  await endTurn(bot.taskId);

  // 托管服务的创建层自己也拒（以后新加的入口都走这里），在起进程之前。
  await assert.rejects(startDevelopmentService(bot.taskId, { command: "touch x" }, async () => {}), new RegExp(BOT_SERVICE_REFUSAL.slice(0, 12)));
}

// ── ⑤ 回合：续聊结算、框架、沙箱参数 ──────────────────────────────────────
{
  const turn = {
    goalExecution: false, goalPriorStatus: "done", inputExecution: false, system: false,
    sideTurn: false, execution: false, checkpointFollowUp: false,
  };
  assert.equal(turnFollowUpFrom({ status: "done", conversation: true }, { ...turn, execution: true }), "done",
    "对话被系统续跑叫起来也按续聊结算（回到 done，不需要交卷）");
  assert.equal(turnFollowUpFrom({ status: "done", conversation: true }, { ...turn, system: true }), "done");
  assert.equal(turnFollowUpFrom({ status: "done" }, { ...turn, execution: true }), null, "普通任务不受影响");
  assert.equal(turnFollowUpFrom({ status: "paused", conversation: true }, turn), null, "检查点上的不算");

  const fresh = await botTurnFrame((await botById(bot.id))!, "claude", { fresh: true, sessionId: "s-frame", turnToken: "tok-frame" });
  assert.equal(fresh.confine.writeRoot, bot.homeDir);
  assert.deepEqual(fresh.confine.protectedPaths, [repoA], "看得见的项目拒写");
  for (const path of [repoB, DATA_DIR, RUNS_DIR, UPLOADS_DIR, BOTS_DIR, homedir(), join(homedir(), ".claude"), join(homedir(), ".codex")]) {
    assert.ok(fresh.confine.hiddenPaths.includes(path), `用户数据区、Navi 数据、看不见的项目、CLI 会话都拒读：${path}`);
  }
  assert.ok(fresh.confine.readFiles?.includes(join(homedir(), ".gitconfig")), "git 的全局配置单独开口（没有它 git 直接退出）");
  assert.equal(fresh.confine.hiddenPaths.includes(bot.homeDir), false);
  assert.ok(fresh.brief.includes("小助手") && fresh.brief.includes("说话简短。") && fresh.brief.includes(bot.homeDir), fresh.brief);
  assert.ok(fresh.completion.includes("不需要调用 complete_task"));
  // 续上的会话：这一版设定已经种进去了就不再重发开场（设定变了才补，见 test-bot-context.ts）。
  await fresh.accepted!("s-frame");
  assert.equal((await botTurnFrame((await botById(bot.id))!, "codex", { fresh: false, sessionId: "s-frame", turnToken: "tok-frame" })).brief, "", "续上的会话不再重发开场");
  await assert.rejects(botTurnFrame((await botById(bot.id))!, "gemini", { fresh: true, sessionId: "s-frame", turnToken: "tok-frame" }), new RegExp(BOT_AGENT_REFUSAL.slice(0, 10)));

  // 读是白名单：拒读区里开口，开口里再拒；更具体的说了算，同一路径既拒又开按开。重叠的几种都在这里。
  const box = {
    writeRoot: "/Users/me/.navi/bots/b1",
    protectedPaths: ["/srv/parent/visible-child", "/Users/me/code/navi/"],
    hiddenPaths: ["/Users", "/Users/me", "/srv/parent", "/Users/me/code/navi/data", "/Users/me/code/navi", "/Users/me/.navi/bots", "~/x"],
    readFiles: ["/Users/me/.gitconfig"],
  };
  const scope = confine.readScope(box);
  assert.equal(scope.denied.includes("/Users/me/code/navi"), false, "同一路径既拒又开：那就是看得见的那个项目本身");
  assert.ok(scope.denied.includes("/srv/parent") && scope.denied.includes("/Users"), "看不见的父项目整片拒读，不因为里面有可见子项目而放弃");
  const settings = confine.claudeConfinedSettings(box) as {
    permissions: { allow: string[]; deny: string[]; defaultMode: string };
    sandbox: { enabled: boolean; allowUnsandboxedCommands: boolean; filesystem: { denyRead: string[]; allowRead: string[] } };
  };
  const { allow, deny } = settings.permissions;
  assert.equal(settings.permissions.defaultMode, "acceptEdits");
  assert.equal(settings.sandbox.enabled, true);
  assert.equal(settings.sandbox.allowUnsandboxedCommands, false, "不许出沙箱重跑");
  for (const rule of ["Read(//srv/parent/visible-child/**)", "Read(//Users/me/code/navi/**)", "Read(//Users/me/.navi/bots/b1/**)", "Read(//Users/me/.gitconfig)"]) {
    assert.ok(allow.includes(rule), `读工具只按开口放行：${rule}：${allow.join()}`);
  }
  assert.equal(allow.some((rule) => rule === "Read" || rule === "Glob" || rule === "Grep"), false, "不再整片放行读工具");
  for (const rule of ["Read(//Users/me/code/navi/data/**)", "Edit(//Users/me/code/navi/data/**)", "Edit(//Users/me/code/navi/**)", "Edit(//srv/parent/visible-child/**)"]) {
    assert.ok(deny.includes(rule), `${rule}：${deny.join()}`);
  }
  assert.equal(deny.some((rule) => rule === "Read(//Users/**)" || rule === "Read(//srv/parent/**)" || rule.includes("bots/b1")), false,
    "整片的拒读区不进读工具的 deny（会把开口一起压死），家目录不拒写");
  assert.deepEqual(settings.sandbox.filesystem.allowRead.sort(),
    ["/Users/me/.gitconfig", "/Users/me/.navi/bots/b1", "/Users/me/code/navi", "/srv/parent/visible-child"]);
  for (const path of ["/Users", "/srv/parent", "/Users/me/code/navi/data", "/Users/me/.navi/bots"]) {
    assert.ok(settings.sandbox.filesystem.denyRead.includes(path), `沙箱拒读 ${path}`);
  }
  assert.deepEqual(confine.CLAUDE_CONFINED_ARGS, ["--permission-mode", "acceptEdits"]);
  assert.deepEqual(confine.claudeConfinedExtraArgs([
    "--dangerously-skip-permissions", "--settings", "{}", "--add-dir=/", "--setting-sources", "user", "--verbose",
  ]), ["--verbose"], "能把沙箱改回去的 profile 参数全摘掉");

  const planned = confine.planCodex(box, "darwin");
  const table = planned.codex.permissions.filesystem;
  assert.equal(table["/"], "read");
  assert.equal(table["/Users"], "none");
  assert.equal(table["/srv/parent"], "none");
  assert.equal(table["/srv/parent/visible-child"], "read", "看不见的父项目里，看得见的子项目单独开口");
  assert.equal(table["/Users/me/code/navi"], "read");
  assert.equal(table["/Users/me/code/navi/data"], "none", "开口里再拒");
  assert.equal(table["/Users/me/.navi/bots"], "none");
  assert.equal(table[box.writeRoot], "write");
  assert.equal(table["/Users/me/.gitconfig"], "read");
  const exec = confine.codexConfinedExecArgs(planned);
  assert.ok(exec.includes('approval_policy="never"') && exec.includes('default_permissions="navi_bot"'), exec.join(" "));
  assert.ok(exec.some((arg) => arg.startsWith("permissions.navi_bot.filesystem={") && arg.includes('"/srv/parent"="none"')), exec.join(" "));
  assert.equal(exec.some((arg) => arg.includes("sandbox")), false, "不再传 --sandbox：会盖掉配置档");
  assert.deepEqual(confine.codexConfinedExtraArgs([
    "--yolo", "-s", "danger-full-access", "--sandbox=danger-full-access", "-a", "on-request", "--add-dir", "/",
    "-c", 'sandbox_mode="danger-full-access"', "--config=approval_policy=\"on-request\"",
    "-c", "sandbox_workspace_write.writable_roots=[\"/\"]", "-c", "profiles.x.sandbox_mode=\"danger-full-access\"",
    "-p", "x", "--profile=x", "-c", "profile=x", "-c", "default_permissions=x", "-c", "permissions.x.filesystem={}",
    "-c", 'model="o3"', "--json",
  ]), ["-c", 'model="o3"', "--json"], "codex 能放宽沙箱的参数与配置覆盖全摘掉，别的留着");
  assert.deepEqual(confine.codexThreadSandbox(planned), { config: { default_permissions: "navi_bot", permissions: { navi_bot: { filesystem: table } } } });
  assert.deepEqual(confine.codexThreadSandbox(), { sandbox: "danger-full-access" }, "普通任务不变");
  assert.deepEqual(confine.codexTurnSandboxPolicy(box), {}, "回合不传 sandboxPolicy，免得盖掉线程的配置档");
  assert.deepEqual(confine.codexTurnSandboxPolicy(), { sandboxPolicy: { type: "dangerFullAccess" } });

  // 目录名带通配字符：规则、沙箱、codex 各有各的写法，写错了就对不上、漏读。真 CLI 的表现见 claude-paths.ts、codex-paths.ts。
  if (process.platform !== "win32") {
    const odd = {
      writeRoot: "/U/me/bots/b1",
      protectedPaths: ["/U/vis", "/U/[bv] (1)", "/U/[hp]/kid", "/U/a]b", "/U/q?v", "/U/s*v"],
      hiddenPaths: ["/U", "/U/vis/[sec]", "/U/vis/plain", "/U/vis/w*q?", "/U/vis/b\\k[1]", "/U/[bv] (1)/x", "/U/[hp]", "/U/a]b/x", "/opt/[o]/p"],
    };
    type Claude = { permissions: { allow: string[]; deny: string[] }; sandbox: { filesystem: { denyRead: string[]; allowRead: string[] } } };
    const mac = confine.claudeConfinedSettings(odd, "darwin") as Claude;
    const has = (list: string[], wanted: string[]) => { for (const one of wanted) assert.ok(list.includes(one), `${one}：${list.join("  ")}`); };
    has(mac.permissions.allow, ["Read(//U/vis/**)", "Read(//U/\\\\[bv] \\(1\\)/**)", "Read(//U/a]b/**)", "Read(//U/s\\\\*v/**)"]);
    assert.equal(mac.permissions.allow.some((rule) => rule.includes("q?v")), false, "`?` 转义不了，放行会连邻居一起放");
    for (const tool of ["Read", "Edit"]) has(mac.permissions.deny, [`${tool}(//U/vis/\\\\[sec]/**)`, `${tool}(//U/vis/plain/**)`, `${tool}(//U/vis/w\\\\*q?/**)`, `${tool}(//U/vis/b\\\\\\\\k\\\\[1]/**)`]);
    has(mac.sandbox.filesystem.denyRead, ["/U", "/U/vis/plain", "/U/vis/[[]sec]", "/U/vis/w?q?", "/U/vis/b\\k[[]1]", "/U/[[]bv] (1)/x", "/U/a]b/x"]);
    has(mac.sandbox.filesystem.denyRead, ["/U/[[x]hp]"]);
    has(mac.sandbox.filesystem.allowRead, ["/U/vis", "/U/[[]bv] (1)", "/U/[[]bv] (1)/**/*", "/U/[[]hp]/kid/**/*", "/[U]/a]b", "/[U]/a]b/**/*"]);
    assert.equal(mac.sandbox.filesystem.allowRead.some((path) => /q\?v|s.v/.test(path)), false, "没有精确写法的不放行");
    // claude 拿放行里的字符组换成 x 的样本去对拒读，对上了就给放行让路：落在开口里的拒读一条都不能对上。
    const sample = (path: string) => path.replace(/\[[^\]]*\]|[*?]+/g, "x");
    assert.deepEqual(["/U/[[]bv] (1)/**/*", "/[U]/a]b/**/*", "/U/[[]hp]/kid"].map(sample), ["/U/xbv] (1)/x/x", "/x/a]b/x/x", "/U/xhp]/kid"]);

    const linux = (confine.claudeConfinedSettings(odd, "linux") as Claude).sandbox.filesystem;
    assert.equal(linux.denyRead.some((path) => /[*?[\]]/.test(path)), false, `Linux 上通配写法的拒读会整条作废，只写确切路径：${linux.denyRead.join("  ")}`);
    has(linux.denyRead, ["/U", "/U/vis", "/opt"]);
    assert.deepEqual(linux.allowRead, ["/U/me/bots/b1", "/U/[[]hp]/kid"], "把它包在里面的开口收回，别的照开");

    const oddPlan = confine.planCodex(odd, "darwin");
    const codex = oddPlan.codex.permissions.filesystem;
    for (const path of ["/U/vis/[[]sec]", "/U/vis/w[*]q[?]", "/U/vis/b?k[[]1]", "/U/[[]bv] (1)/x", "/opt/[[]o]/p"]) assert.deepEqual([codex[path], codex[`${path}/**`]], ["none", "none"], path);
    assert.equal(codex["/U/vis/plain"], "none");
    assert.equal(Object.keys(codex).some((path) => path.includes("hp]")), false, "外面已经整片拒掉的不写：通配写法的拒读压过一切，里面的开口会开不了");
    assert.deepEqual(codex[":workspace_roots"], { ".": "read" });
    const profile = (confine.codexThreadSandbox(oddPlan) as { config: { permissions: { navi_bot: { workspace_roots: unknown } } } }).config.permissions.navi_bot;
    assert.deepEqual(profile.workspace_roots, { "/U/[bv] (1)": true, "/U/[hp]/kid": true, "/U/a]b": true, "/U/q?v": true, "/U/s*v": true }, "放行的带通配字符进不了文件系统表");
    assert.ok(confine.codexConfinedExecArgs(oddPlan).some((arg) => arg.startsWith('permissions.navi_bot.workspace_roots={"/U/[bv] (1)"=true')));
    assert.equal(":workspace_roots" in table, false, "名字普通的不加");
  }

  // Linux 上 codex 的表是另一种写法。
  if (process.platform !== "win32") await (await import("./bot-codex-linux-cases.js")).codexLinuxCases(stage);

  // Windows：规则写法、大小写、方括号、文件本身；命令行工具整个关掉；不传会改目录权限的沙箱。真 CLI 的行为见 claudeWindowsSettings。
  const win = confine.claudeConfinedSettings({
    writeRoot: "C:\\Users\\me\\.navi\\bots\\b1",
    protectedPaths: ["D:\\Work\\Vis\\", "D:\\hid\\[kid]", "C:\\Users\\me\\.navi\\bots\\b1"],
    hiddenPaths: ["C:\\Users\\me", "D:\\hid", "d:\\work\\vis\\INNER", "D:\\Work\\Vis\\[sec]", "d:\\WORK\\vis", "D:\\Work\\Vis\\navi.db"],
    readFiles: ["C:\\Users\\me\\.gitconfig"], disk: { real: {}, alsoHidden: [], shut: [] },
  }, "win32") as { permissions: { allow: string[]; deny: string[] }; sandbox: unknown };
  for (const rule of ["Read(//d/Work/Vis/**)", "Read(//d/hid/\\[kid]/**)", "Read(//c/Users/me/.navi/bots/b1/**)", "Read(//c/Users/me/.gitconfig)"]) {
    assert.ok(win.permissions.allow.includes(rule), `${rule}：${win.permissions.allow.join()}`);
  }
  for (const rule of ["Bash", "PowerShell", "Edit(//d/Work/Vis/**)", "Read(//d/work/vis/INNER/**)", "Edit(//d/work/vis/INNER/**)", "Read(//d/Work/Vis/\\[sec]/**)", "Read(//d/Work/Vis/navi.db)"]) {
    assert.ok(win.permissions.deny.includes(rule), `${rule}：${win.permissions.deny.join()}`);
  }
  assert.equal(win.permissions.deny.some((rule) => /^\w+\(\/\/d\/(hid|WORK\/vis)(\/\*\*)?\)$/.test(rule) || rule.startsWith("Read(//c/") || rule.includes("bots/b1")), false,
    `整片的拒读区、只差大小写的可见项目、家目录都不进 deny：${win.permissions.deny.join()}`);
  assert.deepEqual(win.sandbox, { enabled: false });
  assert.throws(() => confine.planCodex(box, "win32"), /权限/, "codex 在 Windows 上靠改目录权限挡读取，不许起");
  assert.equal(botAgentRefusal("claude", "win32"), null);
  assert.match(botAgentRefusal("codex", "win32") ?? "", /codex 在 Windows 上不能当 Bot/);
  assert.match(botAgentRefusal("antigravity", "win32") ?? "", /只能用 claude/);
  assert.equal(botAgentRefusal("codex", "darwin"), null);

  // Windows 上盘上的事：替人答读取询问的那道钩子（真机表现见 claude-read-gate.ts 头部）、起跑前的查盘（disk-survey.ts）。
  const drives = {
    writeRoot: "C:\\Users\\me\\.navi\\bots\\b1", protectedPaths: ["\\\\nas\\work\\Vis", "Z:\\dead"], hiddenPaths: ["C:\\Users\\me", "\\\\NAS\\work\\vis\\Inner", "Y:\\Vis\\Two"],
  };
  type WindowsSettings = { permissions: { allow: string[]; deny: string[] }; hooks: { PermissionRequest: { hooks: { args: string[] }[] }[] } };
  const scopeOf = (settings: WindowsSettings) => JSON.parse(Buffer.from(settings.hooks.PermissionRequest[0]!.hooks[0]!.args.at(-1)!, "base64").toString()) as { open: string[]; denied: string[] };
  const share = confine.claudeConfinedSettings({ ...drives, disk: {
    real: { "//nas/work/Vis": "//nas/work/Vis" }, alsoHidden: ["//nas/work/Vis/Two"], shut: [{ path: "Z:/dead", why: "x" }],
  } }, "win32") as WindowsSettings;
  assert.ok(share.permissions.allow.includes("Read(//nas/work/Vis/**)"), share.permissions.allow.join());
  assert.equal(share.permissions.allow.some((rule) => rule.includes("dead")), false, "读不到的项目不放行");
  for (const rule of ["Read(//NAS/work/vis/Inner/**)", "Read(//nas/work/Vis/Two/**)"]) assert.ok(share.permissions.deny.includes(rule), share.permissions.deny.join());
  assert.deepEqual(scopeOf(share), { open: ["C:/Users/me/.navi/bots/b1", "//nas/work/Vis"], denied: ["//NAS/work/vis/Inner", "//nas/work/Vis/Two"] });
  assert.deepEqual(scopeOf(confine.claudeConfinedSettings(drives, "win32") as WindowsSettings).open, ["C:/Users/me/.navi/bots/b1"], "没查过盘就只剩家目录");
  assert.equal("hooks" in confine.claudeConfinedSettings(box, "darwin"), false, "macOS 不加钩子");
  assert.equal(await confine.withDiskSurvey(box, "darwin"), box, "macOS 不查盘");

  const gate = await import("../src/executors/claude-read-gate.js");
  const shares = { open: ["//nas/work/Vis", "Z:/Vis", "//nas/up/a.txt"], denied: ["//nas/work/vis/Inner", "Z:/Vis/Inner", "//nas/work/Vis/pk/In", "Z:/Vis/pk/In"] };
  // 盘上：jin → Inner，jout → 外面，jpk → pk（里面套着 In），jsub → sub；INNER~1 是 Inner 的短名；nope 开头的不存在。
  const real = (path: string) => /\/nope/.test(path) ? null : path.replace(/^z:/i, "//nas/work").replace(/\/jout\b/, "/../other").replace("/Vis/../other", "/other")
    .replace(/\/(jin|INNER~1)\b/, "/Inner").replace(/\/jpk\b/, "/pk").replace(/\/jsub\b/, "/sub");
  const asks = (tool: string, input: Record<string, unknown>, cwd = "C:\\b1") => gate.readAllowed(shares, { tool_name: tool, tool_input: input, cwd }, real);
  for (const path of [
    "\\\\nas\\work\\Vis\\a.md", "//NAS/WORK/vis/sub/a.md", "z:\\vis\\a.md", "\\\\nas\\up\\a.txt", "\\\\nas\\work\\Vis",
    "Z:\\Vis\\note~1.md", "\\\\nas\\work\\Vis\\back~2024\\a..b.md", "Z:\\Vis\\a...b.md", "Z:\\Vis\\x\\..\\a.md", "Z:\\Vis\\jsub\\a.md", "Z:\\Vis\\nope.md",
  ]) assert.ok(asks("Read", { file_path: path }), path);
  for (const path of [
    "\\\\nas\\work\\Vis\\INNER\\a.md", "Z:\\Vis\\Inner", "\\\\nas\\work\\Vis2\\a.md", "\\\\nas\\work", "\\\\other\\work\\Vis\\a.md", "D:\\Vis\\a.md", "a.md",
    "\\\\nas\\work\\Vis\\x\\..\\Inner\\a.md", "\\\\nas\\work\\Vis\\Inner.\\a.md", "\\\\nas\\work\\Vis\\Inner \\a.md", "\\\\nas\\work\\Vis\\INNER~1\\a.md",
    "\\\\nas\\work\\Vis\\a.md::$DATA", "\\\\?\\UNC\\nas\\work\\Vis\\a.md", "\\\\.\\Z:\\Vis\\a.md", "Z:\\Vis\\jin\\a.md", "Z:\\Vis\\jout\\a.md", "Z:\\Vis\\nope~1.md",
  ]) assert.equal(asks("Read", { file_path: path }), false, path);
  assert.ok(asks("Grep", { pattern: "x", path: "\\\\nas\\work\\Vis" }) && asks("Grep", { pattern: "x" }, "\\\\nas\\work\\Vis") && asks("Grep", { pattern: "x", path: "Z:\\Vis\\jsub" }));
  assert.equal(asks("Grep", { pattern: "x" }) || asks("Grep", { pattern: "x", path: "\\\\nas\\work" }), false);
  assert.ok(asks("Read", { file_path: "Z:\\Vis\\jpk\\a.md" }));
  assert.equal(asks("Grep", { pattern: "x", path: "Z:\\Vis\\jpk" }) || asks("Glob", { pattern: "\\\\nas\\work\\Vis\\jpk\\**\\*" }), false, "经联接搜一个里面还套着拒读项的目录：拒读规则对不上搜出来的路径");
  for (const input of [
    { pattern: "**/*.md", path: "Z:\\Vis" }, { pattern: "\\\\nas\\work\\Vis\\**\\*.md" }, { pattern: "Z:/Vis/{a,b}/*" }, { pattern: "a..b*", path: "Z:\\Vis" },
    { pattern: "Z:/Vis/a..b/*.md" }, { pattern: "Z:/Vis/a(1)!/*" }, { pattern: "Z:/Vis/back~2/*" }, { pattern: "Z:/Vis/a.md" },
  ]) assert.ok(asks("Glob", input), JSON.stringify(input));
  for (const input of [{ pattern: "//nas/work/*/a" }, { pattern: "../*", path: "Z:\\Vis" }, { pattern: "Z:/Vis/*/../../other/*" }, { pattern: "//nas/work/Vis/Inner/*" }, { pattern: "//nas/other/*", path: "Z:\\Vis" }, { pattern: "Z:/*" }]) {
    assert.equal(asks("Glob", input), false, JSON.stringify(input));
  }
  assert.equal(asks("Write", { file_path: "\\\\nas\\work\\Vis\\a.md" }) || asks("Bash", { command: "ls" }), false, "只答读，别的不表态");

  const { lineage, tailsInside } = await import("../src/executors/file-identity.js");
  // 盘上：[卷, 编号, 时间]，没写时间就按编号来。没列的是「确实没有」；null 是答不上来。//pc 就是这台电脑自己，//vm 是另编了一套号、
  // 转手把 D: 开出来的（虚拟机、WSL 那种）；//pc/deep 的根开在 D:/x/sub 上。
  const ids: Record<string, [number, number, number?] | null> = {
    "//pc/d$": [1, 5], "//pc/d$/x": [1, 70], "//pc/d$/x/in": [1, 71], "D:": [1, 5], "D:/x": [1, 70], "D:/x/in": [1, 71], "D:/work": [1, 60], "D:/x/.cfg": [1, 73],
    "//pc/deep": [1, 75], "//pc/deep/in": [1, 76], "//vm/d": [9, 905, 5], "//vm/d/x": [9, 970, 70], "//vm/d/x/in": [9, 971, 71], "//vm/d/x/dark": null,
    "C:": [4, 5], "C:/y": [4, 90], "C:/y/in": [4, 92], "C:/me": [4, 93], "C:/me/.cfg": [4, 94],
    "//nas/a": [2, 80], "//nas/a/x": [2, 90], "//nas/a/x/.cfg": [2, 95], "//nas/b": [3, 81], "//nas/b/z": [3, 82], "W:": [3, 81], "W:/z": [3, 82], "//off/s": null, "D:/locked": null, "D:/locked/x": [1, 72],
  };
  const idOf = async (path: string) => {
    const id = ids[path];
    if (!id) return id === null ? null : "absent" as const;
    const time = BigInt(id[2] ?? id[1]) * 10_000_000_000n;
    return { dev: BigInt(id[0]), ino: BigInt(id[1]), born: time, changed: time };
  };
  const tails = async (open: string, hidden: string, real = hidden) => tailsInside((await lineage(open, idOf))!, { named: (await lineage(hidden, idOf))!, placed: (await lineage(real, idOf))! }, idOf);
  assert.deepEqual(await tails("//pc/d$/x", "D:/x/in/deep"), ["/in/deep"], "本地写法登记的，认得出套在共享写法的项目里");
  assert.deepEqual(await tails("D:/x", "//pc/d$/x/in"), ["/in"], "反过来也认得出");
  assert.deepEqual(await tails("D:/x", "D:/x/in"), ["/in"]);
  assert.deepEqual(await tails("//vm/d/x", "D:/x/in"), ["/in"], "对面另编了一套号：同一段走过去建的时间对得上");
  assert.deepEqual(await tails("D:/x", "//vm/d/x/in"), ["/in"], "反过来也一样");
  assert.deepEqual(await tails("//vm/d/x", "D:/x/dark"), ["/dark"], "对面那一个问不出来：宁可多拒");
  // 确认不在里面的几种凭据。
  assert.deepEqual(await tails("D:/x", "C:/me/.cfg"), [], "本机两个卷：名字一样也不是一处");
  assert.deepEqual(await tails("//nas/a/x", "C:/me/.cfg"), [], "本机的往上问到了卷的根；项目里同名的那个是另一个");
  assert.deepEqual(await tails("//nas/a/x", "C:/y/in"), [], "编号碰巧一样，走过去没有那一段");
  assert.deepEqual(await tails("D:/x", "//nas/b/z"), [], "不在同一个卷上");
  assert.deepEqual(await tails("D:/x", "//pc/d$/work"), [], "共享的根就在项目上面，一层不缺");
  assert.deepEqual(await tails("//pc/d$/x", "D:/x"), [], "同一个目录登记了两次，看得见的说了算");
  // 没有凭据的不能当成不在里面。
  assert.equal(await tails("D:/x", "//pc/deep/in"), null, "自己开的共享，根开在哪儿看不出来");
  for (const hidden of ["//nas/b/z", "//nas/a/x/.cfg", "//pc/d$/work"]) assert.equal(await tails("//nas/a/x", hidden), null, `两头都在网络上：${hidden}`);
  assert.equal(await tails("//nas/a/x", "W:/z", "//nas/b/z"), null, "映射成盘符的也算在网络上");
  assert.ok(await lineage("D:/gone/x", idOf), "盘在、目录没了，算核清了");
  for (const path of ["//off/s/x", "E:/x", "//gone/s/x", "D:/locked/x"]) assert.equal(await lineage(path, idOf), null, `${path}：主机不通、盘没接上、中间有一层问不出来，都不算核清`);

  const disk = await import("../src/executors/disk-survey.js");
  const at = (path: string, there = true, numbered = there, where: string | null = path) => ({ path, real: where, there, numbered });
  const opens = ["//nas/a", "Z:/m", "//nas/gone", "//dav/x", "D:/ram", "//slow/x", "D:/l"];
  const clear = (hidden: string) => opens.map((open) => ({ open, hidden, tails: open === "Z:/m" ? ["/in"] : [] }));
  const answers = [at("//nas/a"), at("Z:/m", true, true, "//pc/m"), at("//nas/gone", false), at("//dav/x", true, false), at("D:/ram", true, true, null), at("D:/l")];
  const whole = disk.readSurvey({ opens, hidden: ["D:/h", "//far/h"], others: [] }, [...answers, ...clear("D:/h"), ...clear("//far/h")], "没回应");
  assert.deepEqual(whole.alsoHidden, ["Z:/m/in", "//pc/m/in"], "登记的写法和真实路径两种都拒");
  assert.deepEqual(whole.shut.map(({ path }) => path), ["//nas/gone", "//dav/x", "D:/ram", "//slow/x"], "打不开、没编号、真实位置问不出来、没答的不放行");
  assert.match(whole.shut[3]!.why, /没回应/);
  const part = disk.readSurvey({ opens, hidden: ["D:/h", "//far/h/secret-name"], others: [] }, [...answers, ...clear("D:/h")], "没回应");
  assert.deepEqual(part.shut.map(({ path }) => path), opens, "有一个隐藏目录没核清就都不放行：别的主机上的、本地盘上的项目也一样");
  assert.ok(part.shut.at(-1)!.why.includes("//far 上") && !JSON.stringify(part.shut).includes("secret-name"), "只说在哪台主机上，不把看不见的项目告诉 Bot");
  const murky = disk.readSurvey({ opens: ["//nas/a", "D:/l"], hidden: ["//far/h/secret-name", "//pc/h/secret-name"], others: [] }, [
    at("//nas/a"), at("D:/l"), ...["//nas/a", "D:/l"].map((open) => ({ open, hidden: "//far/h/secret-name", tails: open === "D:/l" ? [] : null })), ...["//nas/a", "D:/l"].map((open) => ({ open, hidden: "//pc/h/secret-name", tails: null })),
  ], "没回应");
  assert.deepEqual(murky.shut.map(({ path }) => path), ["//nas/a", "D:/l"], "问全了也说不准的，不能当成核清了");
  assert.ok(/也在网络上（\/\/far、\/\/pc）/.test(murky.shut[0]!.why) && /登记在 \/\/pc 上/.test(murky.shut[1]!.why) && !JSON.stringify(murky.shut).includes("secret-name"), JSON.stringify(murky.shut));
  assert.deepEqual(disk.readSurvey({ opens: ["D:/l", "D:/k"], hidden: ["D:/h"], others: [] }, [at("D:/l"), at("D:/k"), { open: "D:/l", hidden: "D:/h", tails: [] }], "").shut.map(({ path }) => path), ["D:/k"], "核到哪个放行哪个");
  const [dirA, linkA] = [join(stage, "survey", "a"), join(stage, "survey-link")];
  mkdirSync(join(dirA, "in"), { recursive: true });
  symlinkSync(join(stage, "survey"), linkA);
  const live = await disk.surveyDisk({ opens: [join(linkA, "a"), join(stage, "survey", "nope")], hidden: [join(dirA, "in")], others: [] }, 20_000);
  assert.equal(live.real[join(linkA, "a")], realpathSync(dirA), "真起子进程，联接解得开");
  assert.deepEqual(live.shut.map(({ path }) => path), [join(stage, "survey", "nope")]);
  const began = Date.now();
  const late = await disk.surveyDisk({ opens: [dirA], hidden: [], others: [] }, 1);
  assert.ok(Date.now() - began < 1500 && /秒没有回应/.test(late.shut[0]!.why), "到点就走，不等子进程");
}

// ── 改设置：换执行器下一轮生效；派活默认 ─────────────────────────────────
{
  const patched = await call(`/api/bots/${bot.id}`, "PATCH", {}, {
    name: "大助手", executor: { agentType: "codex" }, dispatchTarget: { agentType: "claude", model: "opus" },
    visibleProjectIds: null, paused: true,
  });
  assert.equal(patched.status, 200, patched.text);
  const row = (await db.select().from(tasks).where(eq(tasks.id, bot.taskId)))[0]!;
  assert.equal(row.agentType, "codex", "换执行器就是改对话任务的列，下一轮按它挑会话");
  assert.equal(row.model, null, "换了执行器，旧模型不跟着走");
  assert.equal(row.title, "大助手");
  assert.equal((await db.select().from(projects).where(eq(projects.id, botRow.projectId)))[0]!.name, "大助手");
  assert.equal(patched.body.paused, true);
  assert.equal(patched.body.visibleProjectIds, null);
  assert.equal((await call(`/api/bots/${bot.id}`, "PATCH", {}, { executor: { agentType: "gemini" } })).status, 400);
  assert.equal((await call(`/api/bots/${bot.id}`, "PATCH", {}, { paused: "yes" })).status, 400);
  assert.notEqual(patched.body.updatedAt, created.body.updatedAt);

  // 暂停：自动唤醒按住（定时、等别的任务、哨兵结果、起跑前冻结闸），用户自己排着的那句照常送。
  assert.deepEqual(await taskHoldOf({ id: bot.taskId }), { kind: "bot", botId: bot.id });
  assert.equal((await freezeFacts(bot.taskId, true))?.source, "bot-pause");
  assert.equal(botAutoWake({ mode: "queued" }), false);
  assert.equal(botAutoWake({ mode: "scheduled" }), true);
  assert.equal(botAutoWake({ mode: "after" }), true);
  const conversationRow = (await db.select().from(tasks).where(eq(tasks.id, bot.taskId)))[0]!;
  const verdictOf = async (mode: "queued" | "scheduled") => (await deliveryVerdictOf({
    ...pendingMessageRow({ taskId: bot.taskId, text: "hi", mode, sendAt: new Date(Date.now() - 1000) }),
    afterDone: false, afterEndedAt: null, afterWaitReason: null,
  }, conversationRow, new Date())).verdict.action;
  assert.equal(await verdictOf("scheduled"), "wait", "暂停时定时消息等着");
  const facts = (await deliveryVerdictOf({
    ...pendingMessageRow({ taskId: bot.taskId, text: "hi", mode: "scheduled", sendAt: new Date(Date.now() - 1000) }),
    afterDone: false, afterEndedAt: null, afterWaitReason: null,
  }, conversationRow, new Date())).facts;
  assert.equal(facts.botPaused, true, "等的理由传到底：托盘说「Bot 已暂停」，滞留告警不出声");
  assert.equal(await verdictOf("queued"), "deliver", "用户自己排着的那句照常送");
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { paused: false });
  assert.equal(await taskHoldOf({ id: bot.taskId }), null);
  assert.equal(await verdictOf("scheduled"), "deliver", "恢复后照常送");

  const AS_BOT = await asBot(bot.taskId, "turn-bot-2");
  assert.deepEqual(ids(await call("/api/projects", "GET", AS_BOT)).sort(), ["p-a", "p-b"], "可见项目改成全部后当场生效");
  await endTurn(bot.taskId);

  // Bot 派的活：有派活默认就用它；不跟 Bot 自己的执行器（codex）走。
  const [withTarget] = await withDispatchDefaults([{ id: "d1", agentType: null, executorId: null }], new Map([["d1", bot.taskId]]));
  assert.equal(withTarget.agentType, "claude");
  assert.equal(withTarget.model, "opus");
  await call(`/api/bots/${bot.id}`, "PATCH", {}, { dispatchTarget: null });
  const [bare] = await withDispatchDefaults([{ id: "d2", agentType: null, executorId: null }], new Map([["d2", bot.taskId]]));
  assert.notEqual(bare.agentType, "codex", "没设派活默认时交给目标项目自己的默认，不是 Bot 自己的执行器");
}

// ── 说完的时刻：窄栏「还没看」比的是回合账，不是任务行的 updatedAt ────────────────
{
  const { sessions, sessionTurns } = await import("../src/db/schema.js");
  const replyOf = async () => (await call("/api/bots", "GET")).list.find((row) => row.id === bot.id)?.lastReplyAt;
  // 上面那段已经改过名、换过执行器、改过派活默认（都推动了对话任务的 updatedAt），一轮都没说过：仍是 null。
  assert.equal(await replyOf(), null, "新建、改名、换执行器都不算 Bot 说了话");

  const stamp = (minute: number) => `2030-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
  await db.insert(sessions).values(
    { id: "s-talk", taskId: bot.taskId, role: "single", agentType: "codex", executor: "codex", startedAt: stamp(0) } as never,
  );
  const turn = (id: string, start: number, end: number | null, outcome: string | null) =>
    ({ id, sessionId: "s-talk", taskId: bot.taskId, startedAt: stamp(start), endedAt: end === null ? null : stamp(end), outcome });
  await db.insert(sessionTurns).values(turn("st-1", 1, 2, "completed") as never);
  assert.equal(await replyOf(), stamp(2), "说完一轮：回合收口的那一刻");
  await db.insert(sessionTurns).values([turn("st-stop", 3, 4, "stopped"), turn("st-open", 5, null, null)] as never);
  assert.equal(await replyOf(), stamp(2), "被停下的、还没收口的都不算说完");

  // 同一条会话行跨回合复用：它上面的 side_turn 是最近那一轮的。后一轮（计划模式）把它改成 true、再改回 false，
  // 都不许改写前面回合的归类 —— 计划模式那一轮在对话里留了回复，同样算说完。
  await db.update(sessions).set({ sideTurn: true }).where(eq(sessions.id, "s-talk"));
  assert.equal(await replyOf(), stamp(2), "会话行被后一轮标成旁路，前面说完的那一轮照样算");
  await db.insert(sessionTurns).values(turn("st-plan", 6, 7, "completed") as never);
  assert.equal(await replyOf(), stamp(7), "计划模式那一轮也是 Bot 说完了");
  await db.update(sessions).set({ sideTurn: false }).where(eq(sessions.id, "s-talk"));
  await db.insert(sessionTurns).values(turn("st-next", 8, null, null) as never);
  assert.equal(await replyOf(), stamp(7), "下一轮还没说完，不提前冒出来");

  await db.update(sessionTurns).set({ endedAt: stamp(9), outcome: "failed" }).where(eq(sessionTurns.id, "st-next"));
  assert.equal(await replyOf(), stamp(9), "出错收场也是这一轮说完了（要人回来看）");
  assert.equal((await call(`/api/bots/${bot.id}`, "PATCH", {}, { name: "又改名" })).status, 200);
  assert.equal(await replyOf(), stamp(9), "改名不推动它");
}

// ── ① 删除：对话、隐藏项目、家目录一起走，派出去的任务留着 ────────────────
{
  await db.insert(tasks).values(task({ id: "t-dispatched", projectId: "p-a", title: "Bot 派的活", originTaskId: bot.taskId }) as never);
  await db.update(tasks).set({ status: "running" }).where(eq(tasks.id, bot.taskId));
  const busy = await call(`/api/bots/${bot.id}`, "DELETE");
  assert.equal(busy.status, 409, `在回答的 Bot 先停再删：${busy.text}`);
  assert.ok(existsSync(bot.homeDir), "拒删就什么都不动");
  await endTurn(bot.taskId);

  const deleted = await call(`/api/bots/${bot.id}`, "DELETE");
  assert.equal(deleted.status, 200, deleted.text);
  assert.equal(existsSync(bot.homeDir), false, "家目录删掉");
  assert.equal((await db.select().from(bots)).length, 0);
  assert.equal((await db.select().from(projects).where(eq(projects.id, botRow.projectId))).length, 0);
  assert.equal((await db.select().from(tasks).where(eq(tasks.id, bot.taskId))).length, 0);
  assert.equal((await db.select().from(tasks).where(eq(tasks.id, "t-dispatched"))).length, 1, "派出去的任务保留");
  assert.equal((await call(`/api/bots/${bot.id}`, "GET")).status, 404);
}

// ── ④ 多人模式：私有，可见项目以主人权限为上限；存量 Bot 跟着认领 ──────────
{
  const legacy = (await call("/api/bots", "POST", {}, { name: "转多人之前建的" })).body as { id: string; taskId: string };
  assert.ok(legacy.id);
  const root = join(stage, "root");
  mkdirSync(join(root, "alice"), { recursive: true });
  mkdirSync(join(root, "bob"), { recursive: true });
  await mode.setInstanceMode("multi", root);
  const alice = await store.createUser({ name: "alice", role: "member", dirName: "alice", gitName: "A", gitEmail: "a@x", createdBy: null });
  const bob = await store.createUser({ name: "bob", role: "member", dirName: "bob", gitName: "B", gitEmail: "b@x", createdBy: alice.id });
  const AS_ALICE = { authorization: `Bearer ${await store.resetUserKey(alice.id)}` };
  const AS_BOB = { authorization: `Bearer ${await store.resetUserKey(bob.id)}` };
  await visibility.addProjectMember({ projectId: "p-a", userId: alice.id, role: "member", addedBy: alice.id });
  await visibility.addProjectMember({ projectId: "p-b", userId: bob.id, role: "member", addedBy: bob.id });
  const boss = await store.createUser({ name: "boss", role: "admin", dirName: "boss", gitName: "C", gitEmail: "c@x", createdBy: null });
  const AS_BOSS = { authorization: `Bearer ${await store.resetUserKey(boss.id)}` };
  await claimExistingDataFor(boss.id);
  assert.deepEqual(ids(await call("/api/bots", "GET", AS_BOSS)), [legacy.id], "转多人时存量 Bot 归初始管理员");
  assert.equal((await call(`/api/bots/${legacy.id}`, "GET", AS_BOSS)).status, 200);
  const LEGACY = await asBot(legacy.taskId, "turn-legacy");
  assert.deepEqual(ids(await call("/api/projects", "GET", LEGACY)).sort(), ["p-a", "p-b"], "主人是管理员：可见项目不设限");
  await endTurn(legacy.taskId);

  // 勾了 alice 看不见的 p-b 也没用：上限是主人的权限。
  const made = await call("/api/bots", "POST", AS_ALICE, { name: "alice 的 Bot", visibleProjectIds: null });
  assert.equal(made.status, 201, made.text);
  const mine = made.body as { id: string; taskId: string };
  assert.equal((await db.select().from(tasks).where(eq(tasks.id, mine.taskId)))[0]!.ownerUserId, alice.id);

  const AS_BOT = await asBot(mine.taskId, "turn-alice-bot");
  assert.deepEqual(ids(await call("/api/projects", "GET", AS_BOT)), ["p-a"], "Bot 看不见主人看不见的项目");
  assert.equal((await call("/api/tasks/t-b", "GET", AS_BOT)).status, 404);
  await endTurn(mine.taskId);

  assert.deepEqual(ids(await call("/api/bots", "GET", AS_ALICE)), [mine.id]);
  assert.equal((await call(`/api/tasks/${mine.taskId}`, "GET", AS_ALICE)).status, 200, "主人打得开自己的对话");
  assert.deepEqual(ids(await call("/api/projects", "GET", AS_ALICE)), ["p-a"], "主人的项目列表里也没有隐藏项目");
  assert.deepEqual(ids(await call("/api/bots", "GET", AS_BOB)), [], "别人的 Bot 不出现");
  for (const [path, method] of [
    [`/api/bots/${mine.id}`, "GET"], [`/api/bots/${mine.id}`, "PATCH"], [`/api/bots/${mine.id}`, "DELETE"],
    [`/api/tasks/${mine.taskId}`, "GET"],
  ] as const) {
    const reply = await call(path, method, AS_BOB, method === "PATCH" ? { name: "抢走" } : undefined);
    assert.equal(reply.status, 404, `${method} ${path} 对别人当不存在：${reply.text}`);
  }
  assert.ok(ids(await call("/api/tasks", "GET", AS_BOB)).every((id) => id !== mine.taskId));

  // 实例管理员看得见一切普通项目，别人的 Bot 仍然私有：单条、批量、事件流同一份判据。
  assert.equal((await call(`/api/tasks/${mine.taskId}`, "GET", AS_BOSS)).status, 404);
  assert.deepEqual(await visibility.visibleTaskIds(
    { kind: "user", userId: boss.id, role: "admin", name: "boss" }, [mine.taskId, "t-a"]), ["t-a"]);
  const bodies = await call("/api/tasks/bodies", "POST", AS_BOSS, { taskIds: [mine.taskId, "t-a"] });
  assert.deepEqual(bodies.list.map((row) => row.taskId), ["t-a"], bodies.text);
  assert.equal((await call("/api/tasks/bodies", "POST", AS_ALICE, { taskIds: [mine.taskId] })).list.length, 1);
  assert.equal(await streams({ kind: "user", userId: boss.id, role: "admin", name: "boss" }, mine.taskId), false, "别人 Bot 的事件不推给管理员");
  assert.equal(await streams({ kind: "user", userId: boss.id, role: "admin", name: "boss" }, "t-a"), true);
  assert.equal(await streams({ kind: "user", userId: alice.id, role: "member", name: "alice" }, mine.taskId), true, "主人收得到");
}

console.log("bots ok");
// 任务动作推送攒 30ms 一批（task-actions-feed.ts），等它落完再关库。
await new Promise((resolve) => setTimeout(resolve, 100));
await releaseTmpDb();
rmSync(stage, { recursive: true, force: true });
