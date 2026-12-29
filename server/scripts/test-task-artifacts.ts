// 生成物面板的清单（server/src/task-artifacts.ts、task-deliverables.ts、reply-files.ts）。
//
// 来源只有两个：任务交付时列的清单，和给用户的回复里给出的文件。钉住：
//   1. 回复里哪些写法算「给出来的」，哪些只是提到（markdownFileRefs + reply-files）；
//   2. complete_task 带的清单：记下来、同一个文件只一条、路径错了不拦完成、身份不对不记、断线补录也记；
//   3. 两个来源合在一起：去重、说明跟着走、交了清单就不再从行内代码里补、别的任务和审查者的不算；
//   4. 变了、没了如实标；工作区清掉之后看合并进来的那一份；外面的文件。
// 跑：npm -w server run test:task-artifacts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { eq } from "drizzle-orm";
import { releaseTmpDb, requireTmpDb } from "./tmp-db.js";

const tmp = mkdtempSync(join(tmpdir(), "navi-task-artifacts-"));
process.env.NAVI_DB = join(tmp, "navi.db");
// 解开软链（macOS 的 /var 是 /private/var）：清单里外面的文件记的是真实路径。
const stage = realpathSync(tmp);
process.env.NAVI_RUNS_DIR = join(stage, "data/runs");
process.env.NAVI_UPLOADS_DIR = join(stage, "data/uploads");
requireTmpDb("task-artifacts");

const PAST = new Date(Date.now() - 60 * 60 * 1000);
const put = (path: string, text = "x", at = PAST) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, at, at);
};

try {
  const { db, ensureSchema } = await import("../src/db/index.js");
  await ensureSchema();
  const { appSettings, projects, sessions, tasks } = await import("../src/db/schema.js");
  const { taskFileRoot } = await import("../src/file-browser.js");
  const { readTaskArtifacts } = await import("../src/task-artifacts.js");
  const { parseDeliverables } = await import("../src/task-deliverables.js");
  const { api } = await import("../src/routes.js");
  await db.insert(appSettings).values({ key: "instanceMode", value: JSON.stringify("single") });

  const shared = join(stage, "shared");
  mkdirSync(shared);
  const at = PAST.toISOString();
  await db.insert(projects).values({ id: "p", name: "p", repoPath: shared, createdAt: at });
  const addTask = async (id: string, extra: Partial<typeof tasks.$inferInsert> = {}, cwd = shared) => {
    await db.insert(tasks).values({
      id, projectId: "p", title: id, body: "-", mode: "single", status: "running", useWorktree: false,
      activeTurnToken: `turn-${id}`, activeDirectionToken: `dir-${id}`, createdAt: at, updatedAt: at, ...extra,
    });
    await db.insert(sessions).values({ id: `s-${id}`, taskId: id, role: "single", agentType: "claude", executor: "claude", cwd, startedAt: at });
  };
  /** 往会话正文里写一回合：说了什么、说完是什么时候。 */
  const say = (id: string, text: string, { session = `s-${id}`, end = new Date(PAST.getTime() + 60_000) } = {}) => {
    const file = join(stage, `data/runs/${id}/${session}.md`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${text}\n\n\x1e${JSON.stringify({ t: "agentEnd", at: end.toISOString() })}\n`, { flag: "a" });
  };
  const list = async (id: string) => readTaskArtifacts(id, (await taskFileRoot(id))!);
  const paths = async (id: string) => (await list(id)).map((item) => item.path).sort();
  const complete = async (id: string, deliverables: unknown, direction = `dir-${id}`) => {
    const response = await api.request(`/tasks/${id}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-navi-turn-token": `turn-${id}`, "x-navi-direction-token": direction },
      body: JSON.stringify({ deliverables }),
    });
    return { status: response.status, body: await response.json() as { confirmed?: boolean; note?: string } };
  };

  // ── 1. 回复里的写法 ─────────────────────────────────────────────────────────
  for (const path of [
    "out/成片.mp4", "out/封面.png", "out/图.png", "out/周报.docx", "out/字幕.srt", "out/样机.html", "out/报告.md", "out/logo.svg",
    "out/顺口.mp4", "web/index.html", "docs/规范.md", "src/icon.svg", "src/app.ts", "out/带行号.md", "out/空 格.pdf", "out/表.png",
  ]) put(join(shared, path));
  await addTask("Reply");
  say("Reply", [
    "![封面](out/封面.png) 和 [图](out/图.png)，[带空格的](<out/空 格.pdf>)，[源码](src/app.ts)，[第 3 行](out/带行号.md#L3)，[站外](https://example.com/a.png)。",
    "成片：`out/成片.mp4`，字幕 `out/字幕.srt`。",
    "- `out/样机.html`\n- **报告**：`out/报告.md`（两页）\n- `out/logo.svg`",
    "| 哪个 | 文件 |\n|---|---|\n| 表 | `out/表.png` |",
    "文件已保存到 `out/周报.docx`，另外还有 `out/顺口.mp4`。",
    "改了 `web/index.html` 的标题，按 `docs/规范.md` 来，图标是 `src/icon.svg`；没有的 `out/没有.mp4` 不算。",
    "```\nout/代码块里的.mp4\n```",
    `[打开](http://localhost:4317/api/open-local?path=${encodeURIComponent(join(shared, "out/成片.mp4"))})`,
  ].join("\n\n"));
  assert.deepEqual(await paths("Reply"), [
    "out/logo.svg", "out/周报.docx", "out/图.png", "out/字幕.srt", "out/封面.png", "out/成片.mp4", "out/报告.md", "out/样机.html", "out/空 格.pdf", "out/表.png", "out/顺口.mp4",
  ].sort(), "图片、链接、单独摆出来的路径算；一句话里提到的源码、带行号的引用、不存在的、代码块里的不算；同一个文件只一条");

  // ── 2. 交付时列的清单 ───────────────────────────────────────────────────────
  for (const path of ["fin/a.mp4", "fin/b.json"]) put(join(shared, path), path);
  put(join(stage, "elsewhere/c.pdf"));
  put(join(stage, "data/uploads/abcdefghijkl-用户的.png"));
  await addTask("List");
  assert.equal((await complete("List", [{ path: "fin/a.mp4" }], "dir-stale")).status, 409);
  assert.deepEqual(await list("List"), [], "身份没对上的那一次不记");
  const first = await complete("List", [
    { path: "fin/a.mp4", note: "成片\n横屏" }, { path: join(shared, "fin/b.json") }, { path: join(stage, "elsewhere/c.pdf"), note: "外面的" },
    { path: "fin/写错了.mp4" }, { path: "fin" }, { path: join(stage, "data/uploads/abcdefghijkl-用户的.png") }, { nope: 1 }, "x",
  ]);
  assert.equal(first.body.confirmed, true, "路径写错不拦完成");
  assert.match(first.body.note ?? "", /fin\/写错了\.mp4、fin。/, "哪几个没找到要说出来，附件不提");
  assert.deepEqual((await list("List")).map(({ path, note, kind, outside }) => ({ path, note, kind, outside })), [
    { path: "fin/a.mp4", note: "成片 横屏", kind: "video", outside: undefined },
    { path: "fin/b.json", note: undefined, kind: "file", outside: undefined },
    { path: join(stage, "elsewhere/c.pdf"), note: "外面的", kind: "pdf", outside: { openable: false } },
  ], "什么类型都能列；目录里的记相对路径，外面的记绝对路径");
  assert.equal((await complete("List", [{ path: join(shared, "fin/a.mp4"), note: "重新导出" }])).body.note, undefined);
  assert.deepEqual((await list("List")).filter((item) => item.path === "fin/a.mp4").map((item) => item.note), ["重新导出"], "同一个文件只留最近那句说明");
  assert.equal((await complete("List", undefined)).body.confirmed, true, "不带清单照常完成");
  assert.equal((await list("List")).length, 3, "这一次没带，不等于把以前的撤了");
  const published = await (await api.request("/tasks/List")).json() as Record<string, unknown>;
  assert.equal("deliverables" in published, false, "清单只从生成物接口出，不跟着任务到处发");

  // ── 3. 两个来源合在一起 ─────────────────────────────────────────────────────
  for (const path of ["mix/正片.mp4", "mix/预览.png", "mix/中间.mp4"]) put(join(shared, path));
  put(join(shared, ".worktrees/Other/别人的.png"));
  put(join(stage, "data/runs/Mix/review/round-1/证据.png"));
  put(join(shared, "server/data/runs/Mix/review/round-1/旧证据.png"));
  await addTask("Mix");
  await complete("Mix", [{ path: "mix/正片.mp4", note: "成片" }]);
  say("Mix", `成片：[正片](mix/正片.mp4)\n\n![预览](mix/预览.png)\n\n中间产物：\`mix/中间.mp4\`\n\n![](${shared}/.worktrees/Other/别人的.png) ![](${stage}/data/runs/Mix/review/round-1/证据.png) ![](server/data/runs/Mix/review/round-1/旧证据.png)`);
  await db.insert(sessions).values({ id: "s-review", taskId: "Mix", role: "reviewer", agentType: "codex", executor: "codex", cwd: shared, startedAt: at });
  say("Mix", "![证据](out/图.png)", { session: "s-review" });
  assert.deepEqual((await list("Mix")).map(({ path, note }) => [path, note]).sort(), [["mix/正片.mp4", "成片"], ["mix/预览.png", undefined]],
    "同一个文件只一条、说明留着；链接和图照收；交了清单就不再从行内代码里补；别的任务的、审查者的（数据目录搬家前留下的也一样）不算");
  await addTask("Lead", { mode: "team" });
  await addTask("Worker", { parentId: "Lead" });
  await complete("Worker", [{ path: "mix/正片.mp4" }]);
  assert.deepEqual(await paths("Lead"), ["mix/正片.mp4"], "调度台那一页收的是整队人交的");

  // ── 4a. 变了、没了 ──────────────────────────────────────────────────────────
  put(join(shared, "st/交了.html"), "v1");
  put(join(shared, "st/碰过.html"), "same");
  put(join(shared, "st/说过.png"));
  put(join(shared, "st/删了.png"));
  put(join(stage, "data/uploads/abcdefghijkl-删了.png"));
  await addTask("State");
  await complete("State", [{ path: "st/交了.html" }, { path: "st/碰过.html" }]);
  say("State", "![](st/说过.png) ![](st/删了.png)");
  writeFileSync(join(stage, "data/runs/State/s-State.trace.jsonl"), `${JSON.stringify({
    at, turnStartedAt: at, event: { kind: "attachment", source: "st/删了.png", ref: 1, path: join(stage, "data/uploads/abcdefghijkl-删了.png") },
  })}\n`);
  const states = async () => Object.fromEntries((await list("State")).map((item) => [item.path, [item.state, item.copy].filter(Boolean).join(" ")]));
  assert.deepEqual(await states(), { "st/交了.html": "", "st/碰过.html": "", "st/说过.png": "", "st/删了.png": "" });
  put(join(shared, "st/交了.html"), "v2", new Date());
  put(join(shared, "st/碰过.html"), "same", new Date());
  put(join(shared, "st/说过.png"), "y", new Date());
  unlinkSync(join(shared, "st/删了.png"));
  assert.deepEqual(await states(), { "st/交了.html": "changed", "st/碰过.html": "", "st/说过.png": "changed", "st/删了.png": "missing abcdefghijkl-删了.png" },
    "内容变了才算改过（只是修改时间变了不算）；没了的图还有正文贴它时的副本");

  // ── 4b. 工作区清掉以后 ──────────────────────────────────────────────────────
  const repo = join(stage, "repo");
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", "-C", cwd, ...args], { encoding: "utf8" }).trim();
  git(repo, "init", "-q", "-b", "main");
  put(join(repo, ".gitignore"), ".worktrees/\ntmp/\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  await db.insert(projects).values({ id: "r", name: "r", repoPath: repo, createdAt: at });
  const tree = join(repo, ".worktrees/Wt");
  git(repo, "worktree", "add", "-q", "-b", "navi/Wt", tree);
  for (const path of ["docs/合进来.html", "docs/后来改.html", "docs/后来删.html", "tmp/没提交.png"]) put(join(tree, path));
  git(tree, "add", "."); git(tree, "commit", "-qm", "work");
  await addTask("Wt", { projectId: "r", useWorktree: true }, tree);
  await complete("Wt", [{ path: "docs/合进来.html" }, { path: join(tree, "docs/后来改.html") }, { path: "docs/后来删.html" }, { path: "tmp/没提交.png" }]);
  say("Wt", `[同一份](${tree}/docs/合进来.html)`);
  assert.deepEqual((await list("Wt")).map((item) => item.state), [undefined, undefined, undefined, undefined]);
  git(repo, "merge", "-q", "--no-ff", "-m", "merge", "navi/Wt");
  const merged = git(repo, "rev-parse", "HEAD");
  git(repo, "worktree", "remove", "--force", tree);
  await db.update(tasks).set({ stage: "accepted", acceptedMergeCommit: merged }).where(eq(tasks.id, "Wt"));
  put(join(repo, "docs/后来改.html"), "z");
  git(repo, "commit", "-qam", "later");
  unlinkSync(join(repo, "docs/后来删.html"));
  put(join(repo, "tmp/没提交.png"), "另一个任务留下的同名文件");
  assert.deepEqual(Object.fromEntries((await list("Wt")).map((item) => [item.path, item.state ?? "在"])), {
    "docs/合进来.html": "在", "docs/后来改.html": "changed", "docs/后来删.html": "missing", "tmp/没提交.png": "missing",
  }, "看的是合并进来的那一份；没合进来的，仓库里碰巧同名的不冒充");
  // 头一次验收没东西可合、补了提交才合进来的：台账上记的还是头一次那个提交。
  await db.update(tasks).set({ acceptedMergeCommit: git(repo, "rev-list", "--max-parents=0", "HEAD") }).where(eq(tasks.id, "Wt"));
  assert.deepEqual(Object.fromEntries((await list("Wt")).map((item) => [item.path, item.state ?? "在"])), {
    "docs/合进来.html": "在", "docs/后来改.html": "在", "docs/后来删.html": "missing", "tmp/没提交.png": "missing",
  }, "记下的那一版里没有、仓库现在有的，照样找得到");

  // ── 5. 断线补录 ─────────────────────────────────────────────────────────────
  const { replayUndeliveredMcpCalls } = await import("../src/mcp-handoff.js");
  await addTask("Replay");
  await db.update(tasks).set({ activeDirectionVersion: 1 }).where(eq(tasks.id, "Replay"));
  const call = { taskId: "Replay", directionToken: "dir-Replay", deliverables: [{ path: "fin/a.mp4", note: "成片" }] };
  put(join(stage, `data/runs/Replay/s-Replay-${at.replace(/[^0-9A-Za-z]/g, "")}.agent-out.jsonl`), JSON.stringify({
    type: "item.completed", item: { id: "i", type: "mcp_tool_call", server: "navi", tool: "complete_task", arguments: call, result: null, error: { message: "Transport closed" }, status: "failed" },
  }));
  assert.equal(await replayUndeliveredMcpCalls({ taskId: "Replay", sessId: "s-Replay", turnStart: at, agentType: "codex" }), 1);
  assert.deepEqual((await list("Replay")).map(({ path, note }) => ({ path, note })), [{ path: "fin/a.mp4", note: "成片" }], "确认没送到、事后补录的那一次，清单一起补上");
  const row = (await db.select({ raw: tasks.deliverables }).from(tasks).where(eq(tasks.id, "List"))).at(0);
  assert.equal(parseDeliverables(row?.raw).length, 3);
  assert.deepEqual(parseDeliverables("{坏的"), []);

  console.log("task artifacts: ok");
} finally {
  await releaseTmpDb();
  rmSync(stage, { recursive: true, force: true });
}
process.exit(0);
