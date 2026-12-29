// 生成物面板的清单（server/src/task-artifacts.ts、task-deliverables.ts、reply-files.ts）。
//
// 来源只有两个：任务交付时列的清单，和给用户的回复里给出的文件。钉住：
//   1. 回复里哪些写法算「给出来的」，哪些只是提到（markdownFileRefs + reply-files）；
//   2. complete_task 带的清单：记下来、同一个文件只一条、路径错了不拦完成、身份不对不记、断线补录也记；
//   3. 两个来源合在一起：去重、说明跟着走、交了清单就以清单为准（之后新给的照收）、别的任务和审查者的不算；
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
  const { appSettings, projects, sessions, sessionTurns, tasks } = await import("../src/db/schema.js");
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
    "export/data.json", "src/theme.css", "package.json", "export/logs/check.json",
  ]) put(join(shared, path));
  await addTask("Reply");
  say("Reply", [
    "![封面](out/封面.png) 和 [图](out/图.png)，[带空格的](<out/空 格.pdf>)，[源码](src/app.ts)，[第 3 行](out/带行号.md#L3)，[站外](https://example.com/a.png)。",
    "成片：`out/成片.mp4`，48 秒，横屏。",
    "字幕：`out/字幕.srt`。后面可以再调。",
    "- `out/样机.html`\n- **报告**：`out/报告.md`（两页）\n- `out/logo.svg`",
    "| 哪个 | 文件 |\n|---|---|\n| 表 | `out/表.png` |",
    "[导出的数据](export/data.json)，[改了这里](src/theme.css)，[配置](package.json)，[核对记录](export/logs/check.json)。",
    "这轮只看了 `out/周报.docx` 和 `out/顺口.mp4`，没有生成任何文件。",
    "改了 `web/index.html` 的标题，按 `docs/规范.md` 来，图标是 `src/icon.svg`；没有的 `out/没有.mp4` 不算。",
    "```\nout/代码块里的.mp4\n```",
    `[打开](http://localhost:4317/api/open-local?path=${encodeURIComponent(join(shared, "out/成片.mp4"))})`,
  ].join("\n\n"));
  assert.deepEqual(await paths("Reply"), [
    "export/data.json", "out/logo.svg", "out/图.png", "out/字幕.srt", "out/封面.png", "out/成片.mp4", "out/报告.md", "out/样机.html", "out/空 格.pdf", "out/表.png",
  ].sort(), "图片、链接、单独摆出来的路径算，什么类型的链接都算；一句话里提到的、源码配置和日志、带行号的、不存在的、代码块里的不算；同一个文件只一条");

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
  const many = Array.from({ length: 320 }, (_, index) => ({ path: `many/${index}.txt` }));
  for (const { path } of many) put(join(shared, path));
  await addTask("Many");
  await complete("Many", many);
  assert.equal((await list("Many")).length, many.length, "交多少列多少");

  const published = await (await api.request("/tasks/List")).json() as Record<string, unknown>;
  assert.equal("deliverables" in published, false, "清单只从生成物接口出，不跟着任务到处发");

  // ── 3. 两个来源合在一起 ─────────────────────────────────────────────────────
  for (const path of ["mix/正片.mp4", "mix/预览.png", "mix/中间.mp4"]) put(join(shared, path));
  put(join(shared, ".worktrees/Other/别人的.png"));
  put(join(stage, "data/runs/Mix/review/round-1/证据.png"));
  put(join(shared, "server/data/runs/Mix/review/round-1/旧证据.png"));
  put(join(shared, "server/data/runs/Mix/free-review/abc/round-1/旧证据.png"));
  await addTask("Mix");
  await complete("Mix", [{ path: "mix/正片.mp4", note: "成片" }]);
  say("Mix", `成片：[正片](mix/正片.mp4)\n\n![预览](mix/预览.png)\n\n中间产物：\`mix/中间.mp4\`\n\n![](${shared}/.worktrees/Other/别人的.png) ![](${stage}/data/runs/Mix/review/round-1/证据.png) ![](server/data/runs/Mix/review/round-1/旧证据.png) ![](server/data/runs/Mix/free-review/abc/round-1/旧证据.png)`);
  await db.insert(sessions).values({ id: "s-review", taskId: "Mix", role: "reviewer", agentType: "codex", executor: "codex", cwd: shared, startedAt: at });
  say("Mix", "![证据](out/图.png)", { session: "s-review" });
  const mix = async () => (await list("Mix")).map(({ path, note }) => [path, note]).sort();
  assert.deepEqual(await mix(), [["mix/正片.mp4", "成片"]], "交了清单就以清单为准，之前的回复里给过的不并进来");
  await db.update(tasks).set({ deliverables: null }).where(eq(tasks.id, "Mix"));
  assert.deepEqual(await mix(), [["mix/中间.mp4", undefined], ["mix/正片.mp4", undefined], ["mix/预览.png", undefined]],
    "没有清单的看回复；同一个文件只一条；别的任务的、审查者的（数据目录搬家前留下的也一样）不算");
  // 交过一份空的、或者一个都没列上的，也是交过了。
  for (const [id, deliverables] of [["Empty", []], ["Lost", [{ path: "mix/没有.mp4" }]]] as const) {
    await addTask(id);
    say(id, "草稿：[初稿](mix/正片.mp4) ![](mix/预览.png)");
    assert.equal((await list(id)).length, 2);
    await complete(id, undefined);
    assert.equal((await list(id)).length, 2, "没带清单的不算交过");
    await complete(id, deliverables);
    assert.deepEqual(await list(id), [], "不退回去看之前的回复");
    say(id, "补一份：[正片](mix/正片.mp4)", { end: new Date(Date.now() + 60_000) });
    assert.deepEqual(await paths(id), ["mix/正片.mp4"], "之后新给的照收");
  }
  // 时钟往回拨过：后交的还是后交的。
  await addTask("Clock");
  await complete("Clock", [{ path: "mix/正片.mp4", note: "旧" }]);
  const ahead = parseDeliverables((await db.select({ raw: tasks.deliverables }).from(tasks).where(eq(tasks.id, "Clock"))).at(0)?.raw)!;
  const future = new Date(Date.now() + 3_600_000).toISOString();
  await db.update(tasks).set({ deliverables: JSON.stringify({ at: future, items: ahead.items.map((item) => ({ ...item, at: future })) }) }).where(eq(tasks.id, "Clock"));
  await complete("Clock", [{ path: "mix/正片.mp4", note: "新" }]);
  assert.deepEqual((await list("Clock")).map((item) => item.note), ["新"]);

  // 外面的图以前贴过旧版，交的是新版：预览只能是交的那一版。
  const picture = join(stage, "elsewhere/图.png");
  const uploads = { red: "redredredred-图.png", blue: "blueblueblue-图.png" };
  for (const [text, name] of Object.entries(uploads)) put(join(stage, "data/uploads", name), text);
  const pasted = (id: string, ...names: string[]) => put(join(stage, `data/runs/${id}/s-${id}.trace.jsonl`), names.map((name, ref) => JSON.stringify({
    at, turnStartedAt: at, event: { kind: "attachment", source: picture, ref, path: join(stage, "data/uploads", name) },
  })).join("\n") + "\n");
  put(picture, "blue");
  await addTask("Repaint");
  pasted("Repaint", uploads.red);
  say("Repaint", `![](${picture})`);
  await complete("Repaint", [{ path: picture, note: "蓝色新版" }]);
  const preview = async () => (await list("Repaint")).map(({ note, copy, state }) => [note, copy, state]);
  assert.deepEqual(await preview(), [["蓝色新版", undefined, undefined]], "旧版的副本不拿来当预览");
  pasted("Repaint", uploads.red, uploads.blue);
  assert.deepEqual(await preview(), [["蓝色新版", uploads.blue, undefined]], "跟交的时候是同一张的才用");
  put(picture, "green", new Date(Date.now() + 60_000));
  say("Repaint", `![](${picture})`, { end: new Date(Date.now() + 120_000) });
  assert.deepEqual(await preview(), [["蓝色新版", uploads.blue, undefined]], "之后又给了一次，按那一次看有没有改过");

  await addTask("Lead", { mode: "team" });
  await addTask("Worker", { parentId: "Lead" });
  await complete("Worker", [{ path: "mix/正片.mp4" }]);
  assert.deepEqual((await list("Lead")).map(({ path, owner }) => [path, owner]), [["mix/正片.mp4", undefined]], "调度台那一页收的是整队人交的；共用一个目录就是同一个文件");

  // 成员各有各的工作目录：同一个相对路径是不同的文件，谁交的就是谁那边的。
  const desk = join(stage, "desk");
  const desks = Object.fromEntries(["Ann", "Bob"].map((id) => [id, join(desk, ".worktrees", id)]));
  await db.insert(projects).values({ id: "d", name: "d", repoPath: desk, createdAt: at });
  put(join(desk, "out/page.html"), "lead");
  put(join(desks.Ann!, "out/page.html"), "ann's page");
  put(join(desks.Bob!, "out/page.html"), "bob's own page");
  put(join(desks.Bob!, "out/说过.png"));
  put(join(desk, "out/共享.mp4"));
  await addTask("Desk", { projectId: "d", mode: "team" }, desk);
  for (const id of ["Ann", "Bob"]) await addTask(id, { projectId: "d", parentId: "Desk", useWorktree: true }, desks[id]);
  await complete("Ann", [{ path: "out/page.html", note: "安的" }, { path: join(desk, "out/共享.mp4") }]);
  await complete("Bob", [{ path: join(desks.Bob!, "out/page.html"), note: "鲍的" }]);
  say("Desk", `[鲍的图](${desks.Bob}/out/说过.png)`);
  const team = (items: Awaited<ReturnType<typeof list>>) => items.map(({ path, note, size, state, owner }) => [owner?.taskId, path, note, size, state].join("|")).sort();
  assert.deepEqual(team(await list("Desk")), [
    "Ann|out/page.html|安的|10|", "Bob|out/page.html|鲍的|14|", "Bob|out/说过.png||1|", "|out/共享.mp4||1|",
  ].sort(), "各按各的目录认，打开时知道去谁那边；落在调度台目录里的就是调度台的");

  // 模型直接生成的图（codex 的生图）：正文里没有地址，但就摊在会话里。
  await addTask("Draw");
  const turns = [0, 10, 20].map((minute) => new Date(PAST.getTime() + minute * 60_000).toISOString());
  for (const [index, startedAt] of turns.entries()) await db.insert(sessionTurns).values({ id: `draw-${index}`, sessionId: "s-Draw", taskId: "Draw", startedAt });
  for (const name of ["aaaaaaaaaaaa-agent-image-1.png", "bbbbbbbbbbbb-agent-image-1.png", "cccccccccccc-agent-image-1.png"]) put(join(stage, "data/uploads", name));
  for (const name of ["a.png", "c.png"]) put(join(stage, "codex/generated_images", name));
  put(join(shared, "draw/成品.png"));
  const trace = (turnStartedAt: string, event: object) => JSON.stringify({ at: turnStartedAt, turnStartedAt, event });
  put(join(stage, "data/runs/Draw/s-Draw.trace.jsonl"), [
    // 老记录：没有标记，靠原件的位置认；副本和原件说的是同一张，数据目录也搬过家。截图跟它同时在跑，先交了上来。
    trace(turns[0]!, { kind: "tool", name: "image_gen" }),
    trace(turns[0]!, { kind: "attachment", computer: "computer.screenshot", path: join(stage, "data/uploads/bbbbbbbbbbbb-agent-image-1.png") }),
    trace(turns[0]!, { kind: "attachment", path: "/old/data/uploads/aaaaaaaaaaaa-agent-image-1.png" }),
    trace(turns[0]!, { kind: "attachment", path: join(stage, "codex/generated_images/a.png") }),
    trace(turns[0]!, { kind: "tool", name: "browser" }),
    trace(turns[0]!, { kind: "attachment", path: join(stage, "data/uploads/bbbbbbbbbbbb-agent-image-1.png") }),
    // 这一回合给了文件：生成的图是做它的素材。
    trace(turns[1]!, { kind: "attachment", generated: true, path: join(stage, "data/uploads/bbbbbbbbbbbb-agent-image-1.png") }),
    trace(turns[2]!, { kind: "attachment", generated: true, path: join(stage, "data/uploads/cccccccccccc-agent-image-1.png") }),
    trace(turns[2]!, { kind: "attachment", computer: "computer.screenshot", path: join(stage, "data/uploads/bbbbbbbbbbbb-agent-image-1.png") }),
    trace(turns[2]!, { kind: "attachment", generated: true, path: join(stage, "codex/generated_images/c.png"), copy: join(stage, "data/uploads/cccccccccccc-agent-image-1.png") }),
    // 同样的内容又生成了一次：没有新副本，原件还是那一份。
    trace(turns[2]!, { kind: "attachment", generated: true, path: join(stage, "codex/generated_images/c.png"), copy: join(stage, "data/uploads/cccccccccccc-agent-image-1.png") }),
  ].join("\n") + "\n");
  const turnText = (startedAt: string, seq: number, text: string) => `\n\x1e${JSON.stringify({ t: "agent", seq, turnStartedAt: startedAt, at: startedAt })}\n${text}\n\n\x1e${JSON.stringify({ t: "agentEnd", at: startedAt, seq: seq + 1, turnStartedAt: startedAt })}\n`;
  put(join(stage, "data/runs/Draw/s-Draw.md"), turnText(turns[0]!, 1, "画好了。") + turnText(turns[1]!, 3, "裁好的在 `draw/成品.png`，可以直接用。\n\n![](draw/成品.png)") + turnText(turns[2]!, 5, `照着 \`draw/成品.png\` 的颜色又画了一张，参考图：\`draw/没有.png\`、\`${stage}/data/uploads/bbbbbbbbbbbb-agent-image-1.png\`。`));
  assert.deepEqual((await list("Draw")).map(({ name, copy, outside }) => [name, copy, !!outside]), [
    ["生成的图片 2.png", "cccccccccccc-agent-image-1.png", true], ["成品.png", undefined, false], ["生成的图片 1.png", "aaaaaaaaaaaa-agent-image-1.png", true],
  ], "没有另外交文件的那几回合，生成的图就是成品，顺口提到的、找不到的、附件都不影响；同一张只出现一次；同时在跑的截图不算");
  // 第二回合交了清单：那一回合为止的都以清单为准，之后画的、之后给的照旧。
  await db.update(tasks).set({ deliverables: JSON.stringify({ at: new Date(Date.parse(turns[1]!) + 1000).toISOString(), items: [{ path: "draw/成品.png", note: "成品", size: 1, mtime: at, digest: null, at: new Date(Date.parse(turns[1]!) + 1000).toISOString() }] }) }).where(eq(tasks.id, "Draw"));
  put(join(shared, "draw/补的.csv"));
  writeFileSync(join(stage, "data/runs/Draw/s-Draw.md"), turnText(turns[0]!, 1, "[初稿](draw/补的.csv)") + turnText(turns[1]!, 3, "过程图：[在这](draw/补的.csv)") + turnText(turns[2]!, 5, "又画了一张。"));
  assert.deepEqual((await list("Draw")).map(({ name, note }) => [name, note]), [["生成的图片.png", undefined], ["成品.png", "成品"]]);
  writeFileSync(join(stage, "data/runs/Draw/s-Draw.md"), turnText(turns[2]!, 5, "补的表：`draw/补的.csv`"));
  assert.deepEqual((await list("Draw")).map(({ name }) => name), ["补的.csv", "成品.png"], "清单之后新给的，跟没交清单时一样处理");
  // 领队生成的图，成员又在回复里给了一次。
  await addTask("DrawLead", { mode: "team" });
  await addTask("DrawMate", { parentId: "DrawLead" });
  put(join(stage, "data/runs/DrawLead/s-DrawLead.trace.jsonl"), `${trace(at, { kind: "attachment", generated: true, path: join(stage, "codex/generated_images/a.png"), copy: join(stage, "data/uploads/aaaaaaaaaaaa-agent-image-1.png") })}\n`);
  assert.deepEqual((await list("DrawLead")).map(({ name }) => name), ["生成的图片.png"]);
  say("DrawMate", `![](${stage}/codex/generated_images/a.png)`);
  assert.deepEqual((await list("DrawLead")).map(({ name, copy }) => [name, copy]), [["a.png", "aaaaaaaaaaaa-agent-image-1.png"]], "同一个文件不管从哪儿说起都只一条");
  unlinkSync(join(stage, "codex/generated_images/a.png"));
  assert.deepEqual((await list("DrawLead")).map(({ state, copy }) => [state, copy]), [["missing", "aaaaaaaaaaaa-agent-image-1.png"]], "原件没了照实说，副本还能看");

  // ── 4a. 变了、没了 ──────────────────────────────────────────────────────────
  put(join(shared, "st/交了.html"), "v1");
  put(join(shared, "st/碰过.html"), "same");
  put(join(shared, "st/说过.png"));
  put(join(shared, "st/删了.png"));
  put(join(stage, "data/uploads/abcdefghijkl-删了.png"));
  await addTask("State");
  await complete("State", [{ path: "st/交了.html" }, { path: "st/碰过.html" }]);
  await addTask("Said");
  say("Said", "![](st/说过.png) ![](st/删了.png)");
  writeFileSync(join(stage, "data/runs/Said/s-Said.trace.jsonl"), `${JSON.stringify({
    at, turnStartedAt: at, event: { kind: "attachment", source: "st/删了.png", ref: 1, path: join(stage, "data/uploads/abcdefghijkl-删了.png") },
  })}\n`);
  const states = async () => Object.fromEntries([...await list("State"), ...await list("Said")].map((item) => [item.path, [item.state, item.copy].filter(Boolean).join(" ")]));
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

  // 团队里成员的工作区清掉以后：看它合进去的那个分支。合进仓库的去仓库看，合进调度台分支的才去调度台看。
  git(repo, "worktree", "add", "-q", "-b", "navi/Boss", join(repo, ".worktrees/Boss"));
  put(join(repo, ".worktrees/Boss/docs/合进来.html"), "调度台的旧版");
  await addTask("Boss", { projectId: "r", mode: "team", useWorktree: true }, join(repo, ".worktrees/Boss"));
  const mate = async (id: string, target: string, into: string) => {
    const dir = join(repo, ".worktrees", id);
    git(repo, "worktree", "add", "-q", "-b", `navi/${id}`, dir, target);
    put(join(dir, "docs/合进来.html"), `${id} 做的新版`);
    put(join(dir, `docs/${id}.html`));
    git(dir, "add", "."); git(dir, "commit", "-qm", id);
    await addTask(id, { projectId: "r", parentId: "Boss", useWorktree: true }, dir);
    await complete(id, [{ path: join(dir, "docs/合进来.html") }, { path: `docs/${id}.html` }]);
    git(into, "checkout", "-q", "--", "."); git(into, "merge", "-q", "--no-ff", "-m", id, `navi/${id}`);
    git(repo, "worktree", "remove", "--force", dir);
    await db.update(tasks).set({ stage: "accepted", acceptedTargetBranch: target, acceptedMergeCommit: git(into, "rev-parse", "HEAD") }).where(eq(tasks.id, id));
  };
  const seen = async () => (await list("Boss")).map(({ path, size, state, owner }) => [owner?.taskId, path, size, state].join("|")).sort();
  await mate("Main", "main", repo);
  put(join(repo, ".worktrees/Boss/docs/合进来.html"), "调度台的旧版");
  say("Boss", `[成员做的](${repo}/.worktrees/Main/docs/Main.html)`);
  const newer = Buffer.byteLength("Main 做的新版");
  assert.deepEqual(await seen(), [`Main|docs/Main.html|1|`, `Main|docs/合进来.html|${newer}|`], "合进仓库的看仓库那一份，调度台里同名的旧版不冒充");
  assert.equal((await taskFileRoot("Main"))!.path, repo, "面板标的是谁，打开时就从谁那边读");
  await mate("Inner", "navi/Boss", join(repo, ".worktrees/Boss"));
  assert.deepEqual((await seen()).filter((line) => line.startsWith("|")), ["|docs/Inner.html|1|", `|docs/合进来.html|${Buffer.byteLength("Inner 做的新版")}|`], "合进调度台分支的就是调度台的");

  // 合进了哪儿都没检出的分支：仓库目录里同名的是另一版。
  git(repo, "branch", "later-release", "main");
  const release = join(repo, ".worktrees/release");
  git(repo, "worktree", "add", "-q", release, "later-release");
  await mate("Far", "later-release~0", release);
  await db.update(tasks).set({ acceptedTargetBranch: "later-release" }).where(eq(tasks.id, "Far"));
  assert.deepEqual((await seen()).filter((line) => line.startsWith("Far")), ["Far|docs/Far.html||missing", "Far|docs/合进来.html||missing"], "没合到这个目录里的，不拿这边的旧版冒充");

  // 合并后没提交（验收的 no_commit）、只打了标签、清掉时根本没验收：这边同名的都不是它交的那一份。
  put(join(repo, "docs/旧页.html"), "仓库里的旧版");
  git(repo, "add", "."); git(repo, "commit", "-qm", "old page");
  const pend = async (id: string, into: string | null, fields: (tree: string | null) => Partial<typeof tasks.$inferInsert>) => {
    const dir = join(repo, ".worktrees", id);
    git(repo, "worktree", "add", "-q", "-b", `navi/${id}`, dir, "main");
    put(join(dir, "docs/旧页.html"), `${id} 的新版`);
    git(dir, "add", "."); git(dir, "commit", "-qm", id);
    await addTask(id, { projectId: "r", useWorktree: true }, dir);
    await complete(id, [{ path: "docs/旧页.html" }]);
    if (into) git(into, "merge", "-q", "--squash", `navi/${id}`);
    const tree = into && git(into, "write-tree");
    git(repo, "worktree", "remove", "--force", dir);
    await db.update(tasks).set(fields(tree)).where(eq(tasks.id, id));
    return (await list(id)).map((item) => item.state ?? "在");
  };
  git(release, "merge", "-q", "--no-edit", "main");
  const pending = (target: string) => (tree: string | null) => ({ stage: "accepted" as const, acceptedTargetBranch: target, acceptedMergeMethod: "no_commit", acceptedPendingTree: tree });
  assert.deepEqual(await pend("PendFar", release, pending("later-release")), ["missing"]);
  assert.deepEqual(await pend("Tagged", null, () => ({ stage: "accepted", acceptedTargetBranch: "main", acceptedMergeMethod: "tagged", acceptedMergeCommit: git(repo, "rev-parse", "HEAD") })), ["missing"]);
  assert.deepEqual(await pend("Dropped", null, () => ({ stage: null })), ["missing"]);
  assert.deepEqual(await pend("NoTree", null, () => ({ stage: "accepted", acceptedTargetBranch: "main", acceptedMergeMethod: "no_commit" })), ["missing"], "没提交又没记下内容的，说不准");
  assert.deepEqual(await pend("NoRecord", null, () => ({ stage: "accepted", acceptedTargetBranch: "later-release" })), ["missing"]);
  assert.deepEqual(await pend("PendHere", repo, pending("main")), ["在"], "没提交但就躺在这个目录里的，内容一样就是它");
  git(repo, "reset", "-q", "--hard");
  assert.deepEqual((await list("PendHere")).map((item) => item.state), ["missing"], "那次合并被丢掉以后，剩下的是旧版");
  await pend("PendDone", repo, pending("main"));
  git(repo, "commit", "-qm", "commit it later");
  await db.update(tasks).set({ acceptedMergeCommit: git(repo, "rev-parse", "HEAD") }).where(eq(tasks.id, "PendDone"));
  put(join(repo, "docs/旧页.html"), "合进来以后又改");
  assert.deepEqual((await list("PendDone")).map((item) => item.state), ["changed"], "后来补提交了的，跟平常合并的一样看");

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
  assert.equal(parseDeliverables(row?.raw)?.items.length, 3);
  assert.equal(parseDeliverables("{坏的"), null);

  console.log("task artifacts: ok");
} finally {
  await releaseTmpDb();
  rmSync(stage, { recursive: true, force: true });
}
process.exit(0);
