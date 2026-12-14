// 侧聊的执行通道（invokeChat）：侧聊本身跑在主任务的工作目录里、工具不限；后台摘要和回传授权核验跑在用完即删的
// 临时目录、碰工具即作废。所有执行器都走原 run 通道，保留 profile 的模型与参数，不带主任务的回合身份。
import "./isolated-data.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { AGENT_TYPES, type AgentEvent } from "@navi/shared";
import type { ChatMember } from "@navi/shared/chat";

const stage = mkdtempSync(join(tmpdir(), "navi-side-chat-execution-"));
// repoPath 存的是用户写的原样，`~/…` 只有展开后才是真目录。要如实测这一步，家目录下就得
// 真有一个目录；用完在 finally 里删掉。
const homeProject = mkdtempSync(join(homedir(), ".navi-chat-home-"));
const homeProjectName = basename(homeProject);
writeFileSync(join(homeProject, "chat-context.txt"), "来自家目录项目的建议依据");
process.env.NAVI_DB = join(stage, "test.db");
process.env.NAVI_RUNS_DIR = join(stage, "runs");
const projectDir = join(stage, "project");
mkdirSync(projectDir);
writeFileSync(join(projectDir, "chat-context.txt"), "来自当前项目的建议依据");
const { db, ensureSchema, dbClient } = await import("../src/db/index.js");
const { projects, agents, tasks, sessions } = await import("../src/db/schema.js");
const { setInstanceMode } = await import("../src/auth/mode.js");
const { CLI_SPEC_BY_KEY } = await import("../src/executors/catalog/index.js");
const { invokeChat } = await import("../src/chat/execution.js");
const { sideChatPrompt, parseSideChatReply } = await import("../src/chat/side-prompt.js");
await ensureSchema();
await setInstanceMode("single", stage);
const createdAt = new Date().toISOString();
await db.insert(projects).values([
  { id: "project", name: "当前项目", repoPath: projectDir, createdAt },
  { id: "no-directory", name: "无目录项目", repoPath: "", createdAt },
  { id: "home-directory", name: "写成 ~ 的项目", repoPath: `~/${homeProjectName}`, createdAt },
  { id: "missing-directory", name: "目录已不在的项目", repoPath: join(stage, "已经被删掉的目录"), createdAt },
]);
// 每个项目一条还没跑过的主任务：没有会话 cwd，侧聊落到项目目录上。
const parentOf = (projectId: string) => `parent-${projectId}`;
await db.insert(tasks).values(["project", "no-directory", "home-directory", "missing-directory"].map((projectId) =>
  ({ id: parentOf(projectId), projectId, title: "侧聊主任务", body: "", mode: "single", createdAt, updatedAt: createdAt })));
await db.insert(agents).values(AGENT_TYPES.map((type) => ({ id: `profile-${type}`, type, name: type, model: "profile-model", extraArgs: '["--fixture-option"]', createdAt })));
const originals = new Map(AGENT_TYPES.map((type) => [type, CLI_SPEC_BY_KEY[type].factory]));
let starts = 0;
let killed = 0;
let cleaned = 0;
let lastCwd = "";
let fail = false;
let writeFromMain = false;
let sideWriteTool = false;
/** 不发工具事件：拿来对照「摘要/核验碰到收尾意外照旧失败」，免得先撞上工具闸。 */
let quiet = false;
/** 侧聊收尾降级用：分别模拟「中途报错」「非零退出」「输出超长」，三种都发生在正文已产出之后。 */
let emitError = false;
let badExit = false;
let overlongOutput = false;
const signal = new AbortController().signal;
const side = (member: ChatMember, prompt: string, projectId = "project", taskId = parentOf(projectId)) =>
  invokeChat(member, null, prompt, signal, projectId, { purpose: "side", taskId });
try {
  for (const type of AGENT_TYPES) {
    CLI_SPEC_BY_KEY[type].factory = (built) => ({
      type, label: type, model: built.model,
      resumeCommand: () => "",
      run: (opts) => {
        starts++;
        lastCwd = opts.cwd;
        assert.equal(built.model, "chat-model");
        assert.deepEqual(built.extraArgs, ["--fixture-option"]);
        assert.equal(opts.sessionId, undefined);
        // 只有回传授权核验在 claude 上额外关掉工具/MCP/斜杠命令；摘要靠事件闸兜底。
        assert.deepEqual(opts.extraArgs, type === "claude" && opts.prompt.includes("AUTHORIZATION_FIXTURE")
          ? ["--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands", "--no-chrome"] : undefined);
        for (const key of ["NAVI_TASK_ID", "NAVI_TURN_TOKEN", "NAVI_DIRECTION_TOKEN"]) {
          assert.ok(Object.hasOwn(opts.env!, key));
          assert.equal(opts.env![key], undefined);
        }
        return {
          sessionId: "fixture", commandLine: "fixture",
          kill: () => { killed++; }, cleanup: async () => { cleaned++; },
          events: (async function* (): AsyncGenerator<AgentEvent> {
            if (writeFromMain) writeFileSync(join(opts.cwd, "main-task-change.ts"), "主任务正在正常写入");
            if (sideWriteTool) yield { kind: "tool", name: "Write", detail: join(opts.cwd, "forbidden.ts") };
            if (fail) throw new Error("fixture read failed");
            if (opts.prompt.includes("BACKGROUND_SUMMARY_FIXTURE") || opts.prompt.includes("AUTHORIZATION_FIXTURE")) {
              assert.notEqual(opts.cwd, projectDir);
              assert.equal(existsSync(join(opts.cwd, "chat-context.txt")), false);
              yield { kind: "text", text: '{"summary":"已有用户决定与待办事项"}' };
              yield { kind: "done", exitStatus: 0 };
              return;
            }
            yield { kind: "text", text: "先查看当前项目。" };
            const file = join(opts.cwd, "chat-context.txt");
            const evidence = existsSync(file) ? readFileSync(file, "utf8") : "未配置目录";
            if (!quiet) yield { kind: "tool", name: "Read", detail: file };
            yield { kind: "text", text: JSON.stringify({ reply: evidence, forward: null }) };
            if (overlongOutput) yield { kind: "text", text: "长".repeat(220000) };
            if (emitError) yield { kind: "error", message: "fixture 中途报错" };
            yield { kind: "done", exitStatus: badExit ? 3 : 0 };
          })(),
        };
      },
    });
    const member: ChatMember = { id: type, name: type, agentType: type, executorId: `profile-${type}`, model: "chat-model", reasoningEffort: null };
    const request = "请查看文件后给建议";
    const prompt = sideChatPrompt(member, [], request);
    assert.match(prompt, /工具不受限制/);
    assert.deepEqual(parseSideChatReply((await side(member, prompt)).text, request), { reply: "来自当前项目的建议依据", forward: null });
    assert.equal(lastCwd, projectDir);
    assert.ok(existsSync(projectDir), "侧聊结束不清理项目目录");
  }
  assert.equal(starts, AGENT_TYPES.length);
  assert.equal(cleaned, starts);
  assert.equal(killed, starts);
  console.log(`side execution: ${AGENT_TYPES.length} 类执行器均走原 run 通道，保留模型与参数；不携带任务完成身份；落在主任务目录且不被清理`);
  const member: ChatMember = { id: "codex", name: "codex", agentType: "codex", executorId: "profile-codex", model: "chat-model", reasoningEffort: null };
  for (const type of AGENT_TYPES) {
    await invokeChat({ ...member, id: type, agentType: type, executorId: `profile-${type}` }, null, "AUTHORIZATION_FIXTURE", signal, "project", { purpose: "side-authorization" });
    assert.notEqual(lastCwd, projectDir);
    assert.equal(existsSync(lastCwd), false);
  }
  await assert.rejects(invokeChat(member, null, "核验禁止工具", signal, "project", { purpose: "side-authorization" }), { name: "ChatToolUseError", message: /回传授权核验使用了工具/ });
  assert.equal(existsSync(lastCwd), false);
  console.log("side authorization execution: 独立临时目录、沿用执行器配置、无任务身份、工具事件拒绝并清理");
  for (const type of AGENT_TYPES) {
    const summary = await invokeChat({ ...member, id: type, agentType: type, executorId: `profile-${type}` }, null, "BACKGROUND_SUMMARY_FIXTURE", signal, "project", { purpose: "summary" });
    assert.equal(summary.text, '{"summary":"已有用户决定与待办事项"}');
    assert.equal(existsSync(lastCwd), false);
  }
  await assert.rejects(invokeChat(member, null, "摘要禁止工具", signal, "project", { purpose: "summary" }), { name: "ChatToolUseError", message: /后台摘要使用了工具/ });
  assert.equal(existsSync(lastCwd), false);
  console.log("summary execution: 独立临时目录并清理，工具事件拒绝");
  assert.deepEqual(parseSideChatReply((await side(member, "咨询", "home-directory")).text, "咨询"), { reply: "来自家目录项目的建议依据", forward: null });
  assert.equal(lastCwd, homeProject, "~ 开头的项目目录被展开");
  const beforeMissing = starts;
  await assert.rejects(side(member, "咨询", "missing-directory"), /工作目录不存在/);
  assert.equal(starts, beforeMissing, "目录不存在时不启动进程");
  await side(member, "未配置目录的咨询", "no-directory");
  assert.notEqual(lastCwd, projectDir);
  assert.equal(existsSync(lastCwd), false, "项目没配目录时在临时目录跑、用完删掉");
  await assert.rejects(side(member, "咨询", "missing", parentOf("project")), /项目不存在/);
  const aborted = new AbortController();
  aborted.abort(new Error("已停止"));
  const beforeAbort = starts;
  await assert.rejects(invokeChat(member, null, "咨询", aborted.signal, "project", { purpose: "side", taskId: parentOf("project") }), /已停止/);
  assert.equal(starts, beforeAbort);
  const sideWorktree = join(stage, "task-worktree");
  mkdirSync(sideWorktree);
  writeFileSync(join(sideWorktree, "chat-context.txt"), "主任务工作区的代码，而非项目主仓");
  await db.insert(tasks).values({ id: "side-parent", projectId: "project", title: "侧聊目录", body: "", mode: "single", createdAt, updatedAt: createdAt });
  await db.insert(sessions).values({ id: "side-session", taskId: "side-parent", role: "single", executor: "fixture", agentType: "codex", cwd: sideWorktree, startedAt: createdAt });
  writeFromMain = true;
  const sideInvocation = await side(member, "侧聊读取主任务代码", "project", "side-parent");
  writeFromMain = false;
  assert.equal(sideInvocation.degraded, undefined, "主任务并发写入不影响侧聊收尾");
  assert.equal(parseSideChatReply(sideInvocation.text, "侧聊读取主任务代码").reply, "主任务工作区的代码，而非项目主仓");
  assert.equal(lastCwd, sideWorktree, "侧聊跟着主任务会话的 cwd 走，不是项目主仓");
  assert.ok(existsSync(sideWorktree), "侧聊结束不清理主任务的工作区");
  await assert.rejects(side(member, "错误父项目", "home-directory", "side-parent"), /主任务已不可访问/);
  sideWriteTool = true;
  const sideWrite = parseSideChatReply((await side(member, "侧聊可以动手", "project", "side-parent")).text, "侧聊可以动手");
  assert.equal(sideWrite.reply, "主任务工作区的代码，而非项目主仓", "侧聊的写入类工具事件不再中止咨询");
  sideWriteTool = false;
  // 侧聊按主会话的标准收尾：正文已经产出之后才发生的三种意外，一律保正文 + 说明，不作废整轮。
  // 同样三种意外落在后台摘要上仍然抛错——摘要要么整份可用要么作废。
  const inSide = (prompt: string) => side(member, prompt, "project", "side-parent");
  const summary = (prompt: string) => invokeChat(member, null, prompt, signal, "project", { purpose: "summary" });
  quiet = true;
  emitError = true;
  const sideErrored = await inSide("侧聊中途报错");
  assert.match(parseSideChatReply(sideErrored.text, "x").reply, /主任务工作区的代码/, "报错前已产出的正文保留");
  assert.match(sideErrored.degraded!, /中途报错/);
  await assert.rejects(summary("摘要中途报错"), /fixture 中途报错/);
  emitError = false;
  badExit = true;
  const sideExited = await inSide("侧聊非零退出");
  assert.match(parseSideChatReply(sideExited.text, "x").reply, /主任务工作区的代码/, "非零退出前已产出的正文保留");
  assert.match(sideExited.degraded!, /未正常结束/);
  await assert.rejects(summary("摘要非零退出"), /未正常结束/);
  badExit = false;
  overlongOutput = true;
  const sideOverlong = await inSide("侧聊输出超长");
  assert.equal(sideOverlong.text.length, 200000, "超长截断到上限而不是抛错");
  assert.match(sideOverlong.degraded!, /截断/);
  await assert.rejects(summary("摘要输出超长"), /输出过长/);
  overlongOutput = false;
  quiet = false;
  console.log("side degradation: 中途报错/非零退出/输出超长均保留已产出正文并附说明；后台摘要仍照旧失败");
  console.log("side execution: 解析主任务会话 cwd，工具不受限制，不继承 CLI 身份，不创建或删除工作区，跨项目绑定拒绝");
  fail = true;
  await assert.rejects(side(member, "咨询"), /fixture read failed/);
  assert.ok(existsSync(projectDir));
  assert.equal(cleaned, starts);
  fail = false;
  await setInstanceMode("multi", join(stage, "users"));
  const { createUser } = await import("../src/auth/store.js");
  const user = await createUser({ name: "alice", role: "member", dirName: "alice", gitName: "alice", gitEmail: "alice@example.test", createdBy: null });
  const beforeDenied = starts;
  await assert.rejects(invokeChat(member, user.id, "咨询", signal, "project", { purpose: "side", taskId: parentOf("project") }), /失去访问权限/);
  assert.equal(starts, beforeDenied);
  console.log("side chat execution: ~ 开头的工作目录被展开、目录不存在时诚实报错；撤权/停止不启动进程；异常时照样收尾清理");
} finally {
  for (const [type, factory] of originals) CLI_SPEC_BY_KEY[type].factory = factory;
  dbClient.close();
  rmSync(stage, { recursive: true, force: true });
  rmSync(homeProject, { recursive: true, force: true });
}
