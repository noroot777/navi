// 生成物面板的清单（server/src/task-artifacts.ts、task-deliverables.ts、reply-files.ts）。
//
// 来源只有两个：任务交付时列的清单，和给用户的回复里给出的文件。钉住：
//   1. 回复里哪些写法算「给出来的」，哪些只是提到（markdownFileRefs + reply-files）；
//   2. complete_task 带的清单：记下来、同一个文件只一条、路径错了不拦完成、身份不对不记、断线补录也记；
//   3. 两个来源合在一起：去重、说明跟着走、交了清单就以清单为准（之后新给的照收）、别的任务和审查者的不算；
//   4. 交出来那一刻就定下是哪一份：之后工作区清掉、原件改了、目录没了，点开的都还是它，绝不换成同名的别的文件。
// 跑：npm -w server run test:task-artifacts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { eq } from "drizzle-orm";
import { splitDelivered } from "@navi/shared/delivered-path";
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
  const { readTaskArtifacts } = await import("../src/task-artifacts.js");
  const { parseDeliverables, rehomeDeliverables } = await import("../src/task-deliverables.js");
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
  const list = async (id: string) => (await readTaskArtifacts(id)).map((item) => ({ ...item, where: join(item.dir, item.name) }));
  const paths = async (id: string) => (await list(id)).map((item) => item.where).sort();
  /** 面板上点开的就是这个地址。读不到的是状态码。 */
  const open = async (id: string, path: string) => {
    const response = await api.request(`/tasks/${id}/file/raw?path=${encodeURIComponent(path)}`);
    return response.status === 200 ? await response.text() : response.status;
  };
  const contents = async (id: string) => Object.fromEntries(await Promise.all((await list(id)).map(async (item) =>
    [item.where, [item.state ?? "在", item.state === "missing" ? "" : await open(id, item.path)].join("|")])));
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
  assert.deepEqual((await list("List")).map(({ where, note, kind, kept }) => [where, note, kind, kept]), [
    ["fin/a.mp4", "成片 横屏", "video", undefined],
    ["fin/b.json", undefined, "file", undefined],
    [join(stage, "elsewhere/c.pdf"), "外面的", "pdf", true],
  ], "什么类型都能列；项目目录里的不另存，外面的存一份");
  assert.equal((await complete("List", [{ path: join(shared, "fin/a.mp4"), note: "重新导出" }])).body.note, undefined);
  assert.deepEqual((await list("List")).filter((item) => item.where === "fin/a.mp4").map((item) => item.note), ["重新导出"], "同一个文件只留最近那句说明");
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
  await db.insert(sessions).values({ id: "s-advice", taskId: "Mix", role: "advisor", agentType: "codex", executor: "codex", cwd: shared, startedAt: at });
  say("Mix", "![依据](out/图.png)", { session: "s-advice" });
  const mix = async () => (await list("Mix")).map(({ where, note }) => [where, note]).sort();
  assert.deepEqual(await mix(), [["mix/正片.mp4", "成片"]], "交了清单就以清单为准，之前的回复里给过的不并进来");
  await db.update(tasks).set({ deliverables: null }).where(eq(tasks.id, "Mix"));
  assert.deepEqual(await mix(), [["mix/中间.mp4", undefined], ["mix/正片.mp4", undefined], ["mix/预览.png", undefined]],
    "没有清单的看回复；同一个文件只一条；别的任务的、审查者和顾问的（数据目录搬家前留下的也一样）不算");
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
  // 顾问那一轮不交活，确认被拒，清单也不记；执行者漏了对顾问表态被提醒的那一次，清单先记着，再确认时不用重列。
  const { adviceValues } = await import("../src/advice/store.js");
  const { claimTurn, releaseTurn } = await import("../src/turn-lock.js");
  const { reviewAdvices } = await import("../src/db/schema.js");
  await addTask("Advised");
  await db.insert(reviewAdvices).values(adviceValues({ taskId: "Advised", trigger: "manual", status: "running", epoch: 0, agentType: "codex", launchedAt: at }));
  assert.equal((await complete("Advised", [{ path: "mix/正片.mp4" }])).status, 409);
  assert.deepEqual(await list("Advised"), []);
  await db.update(reviewAdvices).set({ status: "decided", decidedBy: "advisor", handedAt: at }).where(eq(reviewAdvices.taskId, "Advised"));
  assert.equal(claimTurn("Advised"), true);
  assert.equal((await complete("Advised", [{ path: "mix/正片.mp4" }])).status, 409);
  assert.deepEqual(await paths("Advised"), ["mix/正片.mp4"]);
  assert.equal((await complete("Advised", undefined)).body.confirmed, true);
  assert.deepEqual(await paths("Advised"), ["mix/正片.mp4"]);
  releaseTurn("Advised");
  // 时钟往回拨过：后交的还是后交的。
  await addTask("Clock");
  await complete("Clock", [{ path: "mix/正片.mp4", note: "旧" }]);
  const ahead = parseDeliverables((await db.select({ raw: tasks.deliverables }).from(tasks).where(eq(tasks.id, "Clock"))).at(0)?.raw);
  const future = new Date(Date.now() + 3_600_000).toISOString();
  await db.update(tasks).set({ deliverables: JSON.stringify({ at: future, items: ahead.items.map((item) => ({ ...item, at: future })) }) }).where(eq(tasks.id, "Clock"));
  await complete("Clock", [{ path: "mix/正片.mp4", note: "新" }]);
  assert.deepEqual((await list("Clock")).map((item) => item.note), ["新"]);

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
  assert.deepEqual((await list("Draw")).map(({ name, kept }) => [name, !!kept]), [
    ["生成的图片 2.png", true], ["成品.png", false], ["生成的图片 1.png", true],
  ], "没有另外交文件的那几回合，生成的图就是成品，顺口提到的、找不到的、附件都不影响；同一张只出现一次；同时在跑的截图不算");
  // 会话记录这一次读不了：分不清还有没有，已经收下的都留着。
  const traceFile = join(stage, "data/runs/Draw/s-Draw.trace.jsonl");
  const kept = readdirSync(join(stage, "data/runs/Draw/delivered")).sort();
  renameSync(traceFile, `${traceFile}.away`); mkdirSync(traceFile);
  assert.equal((await list("Draw")).length, 3);
  rmSync(traceFile, { recursive: true }); renameSync(`${traceFile}.away`, traceFile);
  assert.deepEqual(readdirSync(join(stage, "data/runs/Draw/delivered")).sort(), kept);
  // 第二回合交了清单：那一回合为止的都以清单为准，之后画的、之后给的照旧。
  await complete("Draw", [{ path: "draw/成品.png", note: "成品" }]);
  const drawn = parseDeliverables((await db.select({ raw: tasks.deliverables }).from(tasks).where(eq(tasks.id, "Draw"))).at(0)?.raw);
  const handed = new Date(Date.parse(turns[1]!) + 1000).toISOString();
  await db.update(tasks).set({ deliverables: JSON.stringify({ at: handed, items: drawn.items.filter((item) => item.listed).map((item) => ({ ...item, at: handed })) }) }).where(eq(tasks.id, "Draw"));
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
  assert.deepEqual((await list("DrawLead")).map(({ name }) => name), ["a.png"], "同一个文件不管从哪儿说起都只一条");
  unlinkSync(join(stage, "codex/generated_images/a.png"));
  assert.deepEqual((await list("DrawLead")).map(({ state }) => state), [undefined], "生图那一头清掉了原件，存下的那一份还在");

  // ── 4a. 项目目录里的：就是原件，变了、没了照实说 ────────────────────────────
  for (const [path, text] of [["st/交了.html", "v1"], ["st/碰过.html", "same"], ["st/说过.png", "x"], ["st/删了.png", "x"]] as const) put(join(shared, path), text);
  await addTask("State");
  await complete("State", [{ path: "st/交了.html" }, { path: "st/碰过.html" }]);
  await addTask("Said");
  say("Said", "![](st/说过.png) ![](st/删了.png)");
  const states = async () => Object.fromEntries([...await list("State"), ...await list("Said")].map((item) => [item.where, item.state ?? ""]));
  assert.deepEqual(await states(), { "st/交了.html": "", "st/碰过.html": "", "st/说过.png": "", "st/删了.png": "" });
  put(join(shared, "st/交了.html"), "v2", new Date());
  put(join(shared, "st/碰过.html"), "same", new Date());
  put(join(shared, "st/说过.png"), "y", new Date());
  unlinkSync(join(shared, "st/删了.png"));
  assert.deepEqual(await states(), { "st/交了.html": "changed", "st/碰过.html": "", "st/说过.png": "changed", "st/删了.png": "missing" }, "内容变了才算改过，只是修改时间变了不算");
  assert.equal((await contents("State"))["st/交了.html"], "changed|v2");
  // 说完很久才头一次收（老任务）：那时候已经改过了，也照实说。
  await addTask("Late");
  put(join(shared, "st/晚.html"), "x", new Date());
  say("Late", "[页](st/晚.html)");
  assert.deepEqual((await list("Late")).map((item) => item.state), ["changed"]);

  // ── 4b. 自己工作区里的、外面的：存下来的那一份 ──────────────────────────────
  const repo = join(stage, "repo");
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", "-C", cwd, ...args], { encoding: "utf8" }).trim();
  git(repo, "init", "-q", "-b", "main");
  put(join(repo, ".gitignore"), ".worktrees/\ntmp/\n");
  put(join(repo, "docs/页.html"), "仓库里的旧版");
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  await db.insert(projects).values({ id: "r", name: "r", repoPath: repo, createdAt: at });
  const worktree = async (id: string, extra: Partial<typeof tasks.$inferInsert> = {}) => {
    const dir = join(repo, ".worktrees", id);
    git(repo, "worktree", "add", "-q", "-b", `navi/${id}`, dir, "main");
    await addTask(id, { projectId: "r", useWorktree: true, ...extra }, dir);
    return dir;
  };
  const tree = await worktree("Wt");
  const page = [
    '<link rel="stylesheet" href="/assets/a.css"><script type="module" src="./js/app.js"></script>',
    '<img src="图/一 张.png"><img srcset="/assets/s.png 1x, /assets/s2.png 2x"><a href="../别处/外链.html">x</a><img src="https://example.com/no.png"><img src="../../../../秘密.png">',
  ].join("\n");
  // 文档里的链接按文档那一层算，行内代码写的是从仓库根算起的位置，也有直接写绝对路径的。
  const plan = `![图](<shots/a b.png>) [附](附件.pdf) [数](数.csv) [附录](附录.md) \`demo/页.html\` \`${tree}/demo/绝对.html\` [文件地址](file://${encodeURI(`${tree}/demo/绝对.html`)}#a) [仓库里的](${repo}/live.html) [改这行](../src/app.ts:3) \`../src/app.ts\` [没有](没有.png) [站外](https://example.com/a.md)`;
  put(join(repo, "live.html"), "交的时候的样子");
  for (const [path, text] of [
    ["docs/页.html", "它做的新版"], ["tmp/没提交.png", "没提交的"], ["site/dist/index.html", page], ["site/dist/assets/a.css", "a{background:url(/assets/bg.png)}"],
    ["site/dist/assets/bg.png", "bg"], ["site/dist/assets/s.png", "s"], ["site/dist/assets/s2.png", "s2"], ["site/dist/js/app.js", "img.src = 'js里的.webp'"],
    ["site/dist/js里的.webp", "w"], ["site/dist/图/一 张.png", "空格"], ["site/别处/外链.html", "外链"], ["site/dist/没人引用.png", "没人引用"],
    ["notes/方案.md", plan], ["demo/页.html", "它做的样机"], ["demo/绝对.html", "绝对路径写的"], ["notes/数.csv", "1,2"], ["notes/附录.md", "![](附录图.png) [再下一份](别的.md)"], ["notes/附录图.png", "附录的图"], ["notes/别的.md", "别的"], ["notes/没链到.md", "没链到"], ["notes/shots/a b.png", "图"], ["notes/附件.pdf", "附"], ["src/app.ts", "code"],
  ] as const) put(join(tree, path), text);
  put(join(stage, "elsewhere/外.html"), "外面的");
  put(join(stage, "data/runs/Wt/s-Wt.trace.jsonl"), "");
  await complete("Wt", [
    { path: "docs/页.html" }, { path: join(tree, "tmp/没提交.png") }, { path: "site/dist/index.html" }, { path: "notes/方案.md" }, { path: join(stage, "elsewhere/外.html") },
  ]);
  const cards = await list("Wt");
  const card = (name: string) => cards.find((item) => item.name === name)!.path;
  git(tree, "add", "."); git(tree, "commit", "-qm", "work");
  put(join(tree, "docs/页.html"), "交完又改了一版", new Date());
  assert.equal((await contents("Wt"))["docs/页.html"], "changed|它做的新版", "交完又改的照实说，打开的是交的那一份");
  git(tree, "checkout", "-q", "--", ".");
  git(repo, "worktree", "remove", "--force", tree);
  put(join(repo, "tmp/没提交.png"), "另一个任务留下的同名文件");
  unlinkSync(join(stage, "elsewhere/外.html"));
  await db.update(tasks).set({ stage: "accepted", acceptedMergeMethod: "tagged" }).where(eq(tasks.id, "Wt"));
  assert.deepEqual(await contents("Wt"), {
    "docs/页.html": "在|它做的新版", "tmp/没提交.png": "在|没提交的", "site/dist/index.html": `在|${page}`,
    "notes/方案.md": `在|${plan}`, [join(stage, "elsewhere/外.html")]: "在|外面的",
  }, "工作区清掉以后，存下的那一份都还在；仓库里同名的不冒充");
  assert.equal(await open("Wt", card("页.html")), "它做的新版", "清掉之前就摊在屏幕上的卡片，点开还是它");
  // 网页：引用的都跟着存了，预览地址里一样取得到。
  const { pageUrl, file } = await (await api.request(`/tasks/Wt/file?path=${encodeURIComponent(card("index.html"))}`)).json() as { pageUrl: string; file: { path: string } };
  assert.equal(file.path, card("index.html"), "读出来的还是同一个地址");
  const at4 = async (url: string) => { const response = await api.request(url.replace(/^\/api/, "")); return response.status === 200 ? await response.text() : response.status; };
  const html = await at4(pageUrl) as string;
  const css = /href="([^"]+a\.css)"/.exec(html)![1]!;
  assert.equal(await at4(/url\(([^)]+)\)/.exec(await at4(css) as string)![1]!), "bg", "根路径引用落在它那一份里");
  assert.equal(await at4(/srcset="[^,]+, (\S+) 2x/.exec(html)![1]!), "s2");
  const beside = (name: string) => at4(pageUrl.replace(/index\.html$/, name));
  assert.deepEqual([await beside(encodeURI("图/一 张.png")), await beside(encodeURI("js里的.webp")), await beside(encodeURI("../别处/外链.html")), await beside(encodeURI("没人引用.png"))], ["空格", "w", "外链", 404]);
  // 文档里写到的本机文件：不管哪种写法，都是存下的那一份；没存的不给，后来改过的、仓库里同名的都不冒充。
  put(join(repo, "live.html"), "后来改写的"); put(join(repo, "demo/页.html"), "仓库里同名的旧样机");
  const linksOf = async (path: string, id = "Wt") => {
    const { file } = await (await api.request(`/tasks/${id}/file?path=${encodeURIComponent(path)}`)).json() as { file: { links?: { href: Record<string, string>; code: Record<string, string> } } };
    const read = async (table: Record<string, string> = {}) => Object.fromEntries(await Promise.all(Object.entries(table).map(async ([written, to]) => [written, await open(id, to)])));
    return { href: await read(file.links?.href), code: await read(file.links?.code) };
  };
  const { href, code } = await linksOf(card("方案.md"));
  assert.deepEqual({ ...href, ...code }, {
    "shots/a b.png": "图", "附件.pdf": "附", "数.csv": "1,2", "附录.md": "![](附录图.png) [再下一份](别的.md)", "demo/页.html": "它做的样机", [`${tree}/demo/绝对.html`]: "绝对路径写的",
    [`file://${encodeURI(`${tree}/demo/绝对.html`)}#a`]: "绝对路径写的", [`${repo}/live.html`]: "交的时候的样子", "../src/app.ts:3": "code",
  });
  const base = card("方案.md").replace(/方案\.md$/, "");
  assert.deepEqual(await linksOf(`${base}附录.md`), { href: { "附录图.png": "附录的图", "别的.md": "别的" }, code: {} }, "附录里的图、它再链到的文档，也都存了");
  assert.equal((await (await api.request("/tasks/State/file?path=" + encodeURIComponent(card("方案.md")))).json() as { file?: unknown }).file, undefined);
  assert.equal(await open("Wt", `${base}没链到.md`), 404, "没存的就是没有，不去仓库里找");
  assert.equal(typeof await open("Wt", `${base}../../../../s-Wt.trace.jsonl`), "number", "出不了它那一份");
  assert.equal(await open("State", card("页.html")), 404, "别的任务的成品拿到地址也打不开");
  assert.equal((await api.request("/tasks/Wt/file", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: card("页.html"), mode: "permanent", force: true }) })).ok, false);
  assert.equal(await open("Wt", card("页.html")), "它做的新版", "成品不在文件接口里删");

  // 项目目录整个没了：记录和存下的那几份都还在。
  put(join(stage, "gone/在里面.pdf"));
  await db.insert(projects).values({ id: "g", name: "g", repoPath: join(stage, "gone"), createdAt: at });
  await addTask("Gone", { projectId: "g" }, join(stage, "gone"));
  put(join(stage, "elsewhere/外.pdf"), "外面的");
  await complete("Gone", [{ path: "在里面.pdf" }, { path: join(stage, "elsewhere/外.pdf") }]);
  rmSync(join(stage, "gone"), { recursive: true });
  assert.deepEqual(await contents("Gone"), { "在里面.pdf": "missing|", [join(stage, "elsewhere/外.pdf")]: "在|外面的" });

  // 外面的网页引用上一层目录的样式：相对位置照旧，取得到。
  await addTask("Out");
  put(join(stage, "elsewhere/站/页/首页.html"), `<link rel="stylesheet" href="../样式/a.css"><script>const data = "${join(stage, "elsewhere/外.pdf")}"</script>`); put(join(stage, "elsewhere/站/样式/a.css"), "外面的样式");
  await complete("Out", [{ path: join(stage, "elsewhere/站/页/首页.html") }]);
  rmSync(join(stage, "elsewhere/站"), { recursive: true });
  assert.equal(await open("Out", (await list("Out"))[0]!.path.replace("站/页/首页.html", "外.pdf")), 404, "数据里写着的磁盘位置不是网页引用的文件");
  assert.equal(await open("Out", (await list("Out"))[0]!.path.replace("页/首页.html", "样式/a.css")), "外面的样式");

  // 同样的字，链接从文档所在的目录算、行内代码从根目录算，是两个文件：各开各的，谁先写到都一样。
  const same = await worktree("Same");
  put(join(same, "页.html"), "根目录的"); put(join(same, "docs/页.html"), "同目录的"); put(join(same, "图.png"), "根目录的图"); put(join(same, "docs/图.png"), "同目录的图");
  put(join(same, "docs/先链接.md"), "[同目录](页.html)，根目录的：`页.html`，`图.png` ![](图.png)"); put(join(same, "docs/后链接.md"), "`页.html#L3`、`页.html`，[同目录][r]\n\n[r]: 页.html");
  // navi 自己记的东西、外面的文件，跟任务交的重名也各是各的。
  const shared3 = join(stage, "elsewhere/共用.csv").slice(1);
  put(join(same, "links.json"), "交的数据"); put(join(same, ".links.json"), "也是交的"); put(join(same, `.disk/${shared3}`), "工作区里的"); put(`/${shared3}`, "外面的");
  put(join(same, "重名.md"), `[里](.disk/${shared3}) [外](/${shared3}) [数据](links.json)`);
  await complete("Same", ["docs/先链接.md", "docs/后链接.md", "links.json", ".links.json", "重名.md"].map((path) => ({ path })));
  git(repo, "worktree", "remove", "--force", same);
  const sames = Object.fromEntries((await list("Same")).map((item) => [item.name, item]));
  assert.deepEqual(await linksOf(sames["先链接.md"]!.path, "Same"), { href: { "页.html": "同目录的", "图.png": "同目录的图" }, code: { "页.html": "根目录的", "图.png": "根目录的图" } });
  assert.deepEqual(await linksOf(sames["后链接.md"]!.path, "Same"), { href: { "页.html": "同目录的" }, code: { "页.html#L3": "根目录的", "页.html": "根目录的" } });
  assert.deepEqual([await open("Same", sames["links.json"]!.path), await open("Same", sames[".links.json"]!.path)], ["交的数据", "也是交的"]);
  assert.deepEqual((await linksOf(sames["重名.md"]!.path, "Same")).href, { [`.disk/${shared3}`]: "工作区里的", [`/${shared3}`]: "外面的", "links.json": "交的数据" });
  // 那张表读不了：说读不了，不把链接悄悄变成文字。
  const { version } = parseDeliverables((await db.select().from(tasks).where(eq(tasks.id, "Same")))[0]!.deliverables).items.find((item) => item.ref.endsWith("重名.md"))!;
  unlinkSync(join(stage, "data/runs/Same/delivered", version!.dir!, "links.json"));
  assert.equal((await api.request(`/tasks/Same/file?path=${encodeURIComponent(sames["重名.md"]!.path)}`)).ok, false);

  // 网页引用的，不看扩展名：写在引用位置上、真有这个文件，就存。
  const plain = await worktree("Plain");
  for (const name of ["封面", "大图", "小图", "底图", "模型.glb", "a&b", "数据.未知", "字体.xyz", "只是提到"]) put(join(plain, name), name);
  put(join(plain, "页.html"), `<img src="封面"><img srcset='大图 1x, 小图 2x'><div style="background:url(底图)"></div><object data="模型.glb"></object><a href=a&amp;b>x</a><script>load("数据.未知")</script><style>@import "字体.xyz";</style><p>只是提到</p><img src="本来就没有"><a href="/api/x">x</a>`);
  // 引用了却存不进来的：爬出了工作区、写的是磁盘位置。缺什么都写明。
  put(join(repo, ".worktrees/外面的图"), "外"); put(join(plain, "爬出去.html"), '<img src="../外面的图">'); put(join(plain, "磁盘.html"), `<img src="file://${encodeURI(join(repo, ".worktrees/外面的图"))}">`);
  assert.match((await complete("Plain", ["页.html", "爬出去.html", "磁盘.html"].map((path) => ({ path })))).body.note ?? "", /只存下了一部分：爬出去\.html、磁盘\.html。/);
  git(repo, "worktree", "remove", "--force", plain);
  const plains = Object.fromEntries((await list("Plain")).map((item) => [item.name, item]));
  assert.deepEqual(["页.html", "爬出去.html", "磁盘.html"].map((name) => plains[name]!.partial), [undefined, true, true]);
  const near = (name: string) => open("Plain", plains["页.html"]!.path.replace("页.html", name));
  assert.deepEqual(await Promise.all(["封面", "大图", "小图", "底图", "模型.glb", "a&b", "数据.未知", "字体.xyz", "只是提到"].map(near)), ["封面", "大图", "小图", "底图", "模型.glb", "a&b", "数据.未知", "字体.xyz", 404]);

  // 引用的文件在，却读不了：别的照存，写明没存全；本来就没有的不算。
  const shut = await worktree("Shut");
  put(join(shut, "锁着/图.png"), "读不了"); put(join(shut, "好的.png"), "好的"); put(join(shut, "没有的.html"), '<img src="从来没有.png">');
  put(join(shut, "缺.html"), '<img src="锁着/图.png"><img src="好的.png">');
  chmodSync(join(shut, "锁着"), 0);
  assert.match((await complete("Shut", [{ path: "缺.html" }, { path: "没有的.html" }])).body.note ?? "", /只存下了一部分：缺\.html。/);
  chmodSync(join(shut, "锁着"), 0o755);
  assert.equal(await open("Shut", (await list("Shut")).find((item) => item.name === "缺.html")!.path.replace("缺.html", "好的.png")), "好的");

  // 引用的文件多到存不下：说清楚，不当成存全了。
  const heavy = await worktree("Heavy");
  for (let index = 0; index < 2001; index++) put(join(heavy, `图标/${index}.svg`), "");
  put(join(heavy, "多.html"), Array.from({ length: 2001 }, (_, index) => `<img src="图标/${index}.svg">`).join("")); put(join(heavy, "少.html"), '<img src="图标/0.svg">');
  assert.match((await complete("Heavy", [{ path: "多.html" }, { path: "少.html" }])).body.note ?? "", /只存下了一部分：多\.html。/);
  assert.deepEqual(Object.fromEntries((await list("Heavy")).map(({ name, partial }) => [name, partial])), { "多.html": true, "少.html": undefined });

  // 外面几个目录里各放一份同样的封面：是几份。
  await addTask("Covers");
  for (const name of ["抖音", "小红书"]) put(join(stage, `covers/${name}/cover.png`), "同一张");
  await complete("Covers", ["抖音", "小红书"].map((name) => ({ path: join(stage, `covers/${name}/cover.png`) })));
  assert.equal((await list("Covers")).length, 2);

  // 每一回合说完就收，不等人打开面板：工作区随时会清掉。再给一次，换成新的那一份。
  const { bus } = await import("../src/bus.js");
  const fresh = await worktree("Fresh");
  const ended = async (text: string, end: Date) => {
    say("Fresh", text, { end });
    bus.publish({ type: "agent.event", taskId: "Fresh", sessionId: "s-Fresh", event: { kind: "turnEnd" } } as never);
    for (let tries = 0; tries < 200; tries++) {
      const { items } = parseDeliverables((await db.select({ raw: tasks.deliverables }).from(tasks).where(eq(tasks.id, "Fresh"))).at(0)?.raw);
      if (items.some((item) => item.at === end.toISOString())) return;
      await new Promise((done) => setTimeout(done, 20));
    }
    assert.fail("回合结束后没有收");
  };
  put(join(fresh, "out/图.png"), "第一版");
  await ended("![](out/图.png)", new Date(PAST.getTime() + 60_000));
  put(join(fresh, "out/图.png"), "第二版", new Date(PAST.getTime() + 120_000));
  assert.deepEqual(await contents("Fresh"), { "out/图.png": "changed|第一版" });
  await ended("改好了：![](out/图.png)", new Date(PAST.getTime() + 180_000));
  const again = (await list("Fresh"))[0]!.path;
  assert.deepEqual(await contents("Fresh"), { "out/图.png": "在|第二版" });
  git(repo, "worktree", "remove", "--force", fresh);
  await ended("还是那张：![](out/图.png)", new Date(PAST.getTime() + 240_000));
  assert.deepEqual(await contents("Fresh"), { "out/图.png": "在|第二版" }, "再提一次时原件没了，留着以前那一份");
  assert.equal(await open("Fresh", again), "第二版", "地址不变");
  const store = join(stage, "data/runs/Fresh/delivered");
  // 再交一次，停在「存好了、记录还没写」：记录、说明、打开的都还是上一版；下一次存的时候把没用上的清掉。
  const { deliverableSite } = await import("../src/deliverable-store.js");
  put(join(fresh, "out/图.png"), "断在半路的一版");
  const site = await deliverableSite((await db.select().from(tasks).where(eq(tasks.id, "Fresh")))[0]!);
  assert.ok(await site.keep((await site.spotOf("out/图.png", fresh))!));
  assert.equal(readdirSync(store).length, 2);
  assert.equal(await open("Fresh", again), "第二版");
  rmSync(fresh, { recursive: true });
  await ended("又提一次：![](out/图.png)", new Date(PAST.getTime() + 300_000));
  assert.equal(await open("Fresh", again), "第二版");
  assert.equal(readdirSync(store).length, 1, "只留最近一份，在任务自己的运行目录里：删任务时一起删，接力时一起带");
  rmSync(join(stage, "data/runs/Fresh/s-Fresh.md"));
  assert.deepEqual(await list("Fresh"), []);
  assert.deepEqual(readdirSync(store), [], "回复删掉了，存的也删");

  // ── 4c. 老任务：头一次收的时候工作区已经清掉 ────────────────────────────────
  const old = async (id: string, fields: (merge: string, start: string) => Partial<typeof tasks.$inferInsert>) => {
    const start = git(repo, "rev-parse", "HEAD");
    const dir = await worktree(id);
    put(join(dir, "docs/页.html"), `${id} 的新版 <img src="配图.png">`);
    put(join(dir, "docs/配图.png"), `${id} 的配图`);
    put(join(dir, "docs/没提交.html"));
    git(dir, "add", "docs/页.html", "docs/配图.png"); git(dir, "commit", "-qm", id);
    git(repo, "merge", "-q", "--no-ff", "-m", id, `navi/${id}`);
    const merge = git(repo, "rev-parse", "HEAD");
    git(repo, "worktree", "remove", "--force", dir);
    put(join(repo, "docs/页.html"), "别人后来改的"); put(join(repo, "docs/没提交.html"), "别人的");
    git(repo, "add", "."); git(repo, "commit", "-qm", "later");
    say(id, "[页](docs/页.html)\n\n[没提交](docs/没提交.html)\n\n`docs/写到的.html`");
    await db.update(tasks).set({ stage: "accepted", ...fields(merge, start) }).where(eq(tasks.id, id));
    return contents(id);
  };
  const its = (id: string) => ({ "docs/页.html": `在|${id} 的新版 <img src="配图.png">`, "docs/没提交.html": "missing|" });
  const nothing = { "docs/页.html": "missing|", "docs/没提交.html": "missing|" };
  assert.deepEqual(await old("Old", (merge, start) => ({ acceptedMergeMethod: "merge_commit", acceptedMergeCommit: merge, acceptedBaseCommit: start })), its("Old"), "从它合并进去的那个提交里取，不看仓库现在的");
  assert.equal(await open("Old", (await list("Old")).find((item) => item.name === "页.html")!.path.replace("页.html", "配图.png")), "Old 的配图");
  assert.deepEqual(await old("Self", (merge, start) => ({ acceptedMergeMethod: "already_merged", acceptedMergeCommit: merge, worktreeStartCommit: start })), its("Self"));
  assert.deepEqual(await old("Tagged", (merge, start) => ({ acceptedMergeMethod: "tagged", acceptedMergeCommit: merge, acceptedBaseCommit: start })), nothing);
  assert.deepEqual(await old("Blank", () => ({})), nothing, "没记下合到哪儿的，说不准就是不在，仓库里同名的不冒充");
  assert.deepEqual(await old("Untouched", (merge) => ({ acceptedMergeMethod: "merge_commit", acceptedMergeCommit: merge, acceptedBaseCommit: merge })), nothing, "那次合并没动过它，也不冒充");
  // 会话里贴过的图，原图没了用当时存下的副本。
  await addTask("Pasted");
  put(join(stage, "data/uploads/abcdefghijkl-删了.png"), "副本");
  say("Pasted", "![](st/删了.png)");
  put(join(stage, "data/runs/Pasted/s-Pasted.trace.jsonl"), `${trace(at, { kind: "attachment", source: "st/删了.png", ref: 1, path: join(stage, "data/uploads/abcdefghijkl-删了.png") })}\n`);
  assert.deepEqual(await contents("Pasted"), { "st/删了.png": "在|副本" });

  // ── 4d. 团队 ────────────────────────────────────────────────────────────────
  await addTask("Lead", { mode: "team" });
  await addTask("Worker", { parentId: "Lead" });
  await complete("Worker", [{ path: "mix/正片.mp4" }]);
  say("Lead", "[正片](mix/正片.mp4)");
  assert.deepEqual(await paths("Lead"), ["mix/正片.mp4"], "调度台那一页收的是整队人交的；共用一个目录就是同一个文件");
  const boss = await worktree("Boss", { mode: "team" });
  put(join(boss, "docs/页.html"), "调度台的");
  const mates = { Ann: "安的新版", Bob: "鲍的另一版" };
  for (const [id, text] of Object.entries(mates)) {
    const dir = await worktree(id, { parentId: "Boss" });
    put(join(dir, "docs/页.html"), text);
    await complete(id, [{ path: "docs/页.html", note: id }]);
  }
  put(join(repo, ".worktrees/Bob/docs/说过.png"), "鲍的图");
  say("Boss", `[鲍的图](${repo}/.worktrees/Bob/docs/说过.png)`);
  const crew = async () => (await Promise.all((await list("Boss")).map(async (item) => [item.by, item.where, item.state ?? "在", await open("Boss", item.path)].join("|")))).sort();
  const whole = ["Ann|docs/页.html|在|安的新版", "Bob|docs/页.html|在|鲍的另一版", "|docs/说过.png|在|鲍的图"].sort();
  assert.deepEqual(await crew(), whole, "同一个相对路径，各是各的那一份");
  for (const id of ["Ann", "Bob"]) git(repo, "worktree", "remove", "--force", join(repo, ".worktrees", id));
  assert.deepEqual(await crew(), whole, "成员的工作区清掉以后还是各自那一份，调度台里同名的不冒充");
  // 合进调度台之后，那边又提了一次：内容一样就是同一个文件。
  put(join(boss, "docs/页.html"), "安的新版");
  say("Boss", "[合好的页面](docs/页.html)", { end: new Date(Date.now() + 60_000) });
  assert.deepEqual((await crew()).filter((line) => line.includes("安的新版")), ["|docs/页.html|在|安的新版"]);

  // 入口网页一字不差，配的图不一样：是两份。连配图都一样，才是同一份。
  await worktree("Duo", { mode: "team" });
  for (const [id, cover] of [["Red", "红"], ["Blue", "蓝"], ["Blue2", "蓝"]] as const) {
    const dir = await worktree(id, { parentId: "Duo" });
    put(join(dir, "site/index.html"), '<img src="cover.svg">'); put(join(dir, "site/cover.svg"), cover);
    await complete(id, [{ path: "site/index.html" }]);
  }
  const covers = await Promise.all((await list("Duo")).map((item) => open("Duo", item.path.replace("index.html", "cover.svg"))));
  assert.deepEqual(covers.sort(), ["红", "蓝"].sort());

  // Bot 只读得到自己的目录和看得见的项目：别处的文件不替它存，存了它就能从自己的对话里读到。
  put(join(stage, "bot/报告.md"), "自己的"); put(join(stage, "elsewhere/别人的.md"), "读不到的");
  await db.insert(projects).values({ id: "b", name: "b", repoPath: join(stage, "bot"), botId: "bot", createdAt: at });
  await addTask("Bot", { projectId: "b" }, join(stage, "bot"));
  say("Bot", `[报告](报告.md) [别人的](${stage}/elsewhere/别人的.md) [仓库的](${repo}/docs/页.html)`);
  assert.deepEqual(await contents("Bot"), { "报告.md": "在|自己的" });
  assert.equal(existsSync(join(stage, "data/runs/Bot/delivered")), false);
  // 引用到的也一样：它在自己目录里搭一个工作区的样子、写一份提到别处文件的报告和网页、放一个指到外面的链接，都带不进来。
  const den = join(stage, "bot/.worktrees/Bot");
  put(join(stage, "elsewhere/秘密/图.svg"), "别的项目的图");
  put(join(den, "自己的.csv"), "自己的数"); mkdirSync(join(den, "页"));
  symlinkSync(join(stage, "elsewhere/秘密"), join(den, "页/借道")); symlinkSync(join(stage, "elsewhere/别人的.md"), join(den, "借道.txt"));
  put(join(den, "报告.md"), `[别人的](${stage}/elsewhere/别人的.md) \`${stage}/elsewhere/秘密/图.svg\` [借道](借道.txt) ![](页/借道/图.svg) [自己的](自己的.csv)`);
  put(join(den, "页/页.html"), '<img src="借道/图.svg"><a href="../自己的.csv">');
  assert.match((await complete("Bot", [{ path: join(den, "报告.md") }, { path: join(den, "页/页.html") }, { path: join(den, "借道.txt") }])).body.note ?? "", /只存下了一部分/);
  const carriedIn = readdirSync(join(stage, "data/runs/Bot/delivered"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && entry.name !== "links.json");
  assert.deepEqual(carriedIn.map((entry) => entry.name).sort(), ["报告.md", "自己的.csv", "自己的.csv", "页.html"].sort());
  assert.deepEqual(await linksOf((await list("Bot")).find((item) => item.kept && item.name === "报告.md")!.path, "Bot"), { href: { "自己的.csv": "自己的数" }, code: {} });

  // 接力打包：清单和副本是同一刻的。打包开始以后面板又收进新的一版，不会换掉、清掉正在读的那一份。
  const moving = await worktree("Moving");
  const icons = Array.from({ length: 600 }, (_, index) => `图标/${index}.svg`);
  for (const icon of icons) put(join(moving, icon), icon);
  const before = `旧的一版${icons.map((icon) => `<img src="${icon}">`).join("")}`; // 图多，读得久，面板那边先收完
  put(join(moving, "页.html"), before); await complete("Moving", [{ path: "页.html" }]);
  put(join(moving, "页.html"), "新的一版"); put(join(stage, "data/runs/Moving/s-Moving.md"), "");
  say("Moving", "[新网页](页.html)", { end: new Date(Date.now() + 60_000) });
  const { collectRunArtifactsWithDeliverables } = await import("../src/handoff-collect.js");
  const dirOf = (raw: string | null) => parseDeliverables(raw).items.map((item) => item.version!.dir!);
  const { deliverables: stale } = (await db.select().from(tasks).where(eq(tasks.id, "Moving")))[0]!;
  const [early] = await Promise.all([collectRunArtifactsWithDeliverables("Moving", []), list("Moving")]);
  const late = await collectRunArtifactsWithDeliverables("Moving", []);
  assert.deepEqual(dirOf(early.deliverables), dirOf(stale));
  assert.notDeepEqual(dirOf(late.deliverables), dirOf(stale), "收进了新的一版");
  for (const [{ artifacts, deliverables }, text] of [[early, before], [late, "新的一版"]] as const) {
    const [dir] = dirOf(deliverables);
    const packed = artifacts.filter((file) => file.rel.startsWith("delivered/"));
    assert.ok(packed.every((file) => file.rel.startsWith(`delivered/${dir}/`)));
    assert.equal(Buffer.from(packed.find((file) => file.rel.endsWith("页.html"))!.dataBase64, "base64").toString(), text);
  }

  // 接力到另一台机器：另存的跟着运行目录走；留在项目里的到这边的项目里找；那台机器上别的位置不认。
  const carried = parseDeliverables(rehomeDeliverables(JSON.stringify({ at, items: [
    { ref: "Wt:a.html", abs: "/there/a.html", kind: "page", at, listed: true, version: { key: "0123456789ab", dir: "0123456789ab-Ab3xYz", path: "a.html", size: 1, mtime: at, digest: null } },
    { ref: "repo:b.html", abs: "/there/b.html", kind: "page", at, version: { key: "0123456789ac", inPlace: "/there", path: "b.html", size: 1, mtime: at, digest: null } },
    { ref: "/etc/passwd", abs: "/etc/passwd", kind: "file", at, version: { key: "0123456789ad", inPlace: "/etc", path: "passwd", size: 1, mtime: at, digest: null } },
    { ref: "y", abs: "/y", kind: "file", at, version: { key: "0123456789ae", dir: "../../y", path: "y", size: 1, mtime: at, digest: null } },
    { ref: "x", abs: "/x", kind: "file", at, version: { key: "../../../x", path: "x", size: 1, mtime: at, digest: null } },
  ] }), "/here"));
  assert.deepEqual(carried.items.map(({ version }) => version && [version.key, version.inPlace]), [["0123456789ab", undefined], ["0123456789ac", "/here"], undefined, undefined, undefined]);

  // ── 5. 断线补录 ─────────────────────────────────────────────────────────────
  const { replayUndeliveredMcpCalls } = await import("../src/mcp-handoff.js");
  await addTask("Replay");
  await db.update(tasks).set({ activeDirectionVersion: 1 }).where(eq(tasks.id, "Replay"));
  const call = { taskId: "Replay", directionToken: "dir-Replay", deliverables: [{ path: "fin/a.mp4", note: "成片" }] };
  put(join(stage, `data/runs/Replay/s-Replay-${at.replace(/[^0-9A-Za-z]/g, "")}.agent-out.jsonl`), JSON.stringify({
    type: "item.completed", item: { id: "i", type: "mcp_tool_call", server: "navi", tool: "complete_task", arguments: call, result: null, error: { message: "Transport closed" }, status: "failed" },
  }));
  assert.equal(await replayUndeliveredMcpCalls({ taskId: "Replay", sessId: "s-Replay", turnStart: at, agentType: "codex" }), 1);
  assert.deepEqual((await list("Replay")).map(({ where, note }) => [where, note]), [["fin/a.mp4", "成片"]], "确认没送到、事后补录的那一次，清单一起补上");
  const row = (await db.select({ raw: tasks.deliverables }).from(tasks).where(eq(tasks.id, "List"))).at(0);
  assert.equal(parseDeliverables(row?.raw).items.length, 3);
  assert.deepEqual(parseDeliverables("{坏的"), { items: [] });
  assert.ok(splitDelivered((await list("List"))[0]!.path));

  console.log("task artifacts: ok");
} finally {
  await releaseTmpDb();
  rmSync(stage, { recursive: true, force: true });
}
process.exit(0);
