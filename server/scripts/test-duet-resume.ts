// 讨论停下之后从停下处接着谈（duet/record.ts、duet/index.ts resumeDuet）。
//
//   ① 暂停在哪一步 × 怎么继续：开场、逐轮反驳的前后两位、人说了一句之后的回炉、合稿、意见收下了还没送到；手点继续、
//      并行分组继续、串行分组继续、「接着跑」，每一对都要求：停下时记的是「已暂停」；继续后只补没说完的那几句、
//      接着原来那条会话、人的话恰好谈一遍，最后走完；
//   ② 取消就是取消：这一场到此为止，再运行是新的一场，上一场的轮次、方案不混进来；重新排队也是；
//   ③ 从没谈过的讨论，排在队列里、放在并行组里都起得来（以前自动起跑一律报错）；
//   ④ 停在门上、收下的意见被这次暂停按住的：分组继续、接着跑放开之后接着谈；
//   ⑤ 暂停之后又说了一句：先把没说完的补齐，再谈这句；
//   ⑥ 接着谈直接走到门上（一个执行器都不用起）：起它的那一头当场就得到回执，不干等到有人裁决；
//   ⑦ 加记号之前的老记录：重试照旧重来最后那一轮；已经走到头的不当成「停下处」；
//   ⑧ 读讨论记录给界面的那一路看不到开始 / 收口的记号。
//
// 走真实的路由、队列推进、分组运行，只把「起一个 CLI」换成假的。
// 跑法（自带临时库）：npm -w server run test:duet-gate-version（排在它后面）
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { releaseTmpDb } from "./tmp-db.js";

const root = mkdtempSync(join(tmpdir(), "navi-duet-resume-"));
process.env.NAVI_DB = join(root, "navi.db");
process.env.NAVI_RUNS_DIR = join(root, "runs");

let failure: unknown = null;
try {
  const { db, ensureSchema } = await import("../src/db/index.js");
  const { groups, projects, queueItems, tasks } = await import("../src/db/schema.js");
  const { openGateVersion } = await import("../src/duet/gates.js");
  const { resumeDuet } = await import("../src/duet/index.js");
  const { pendingGateNote } = await import("../src/duet/pending-note.js");
  const { readDuetTurns } = await import("../src/duet/transcript-reads.js");
  const { mountDispatchHoldRoutes } = await import("../src/dispatch-hold-routes.js");
  const { ClaudeExecutor } = await import("../src/executors/claude.js");
  const { CodexExecutor } = await import("../src/executors/codex.js");
  const { mountGroupRoutes } = await import("../src/group-routes.js");
  const { startLaunchRequests } = await import("../src/launch-request.js");
  const { isTurnClaimed } = await import("../src/runs.js");
  const { mountTaskRunRoutes } = await import("../src/task-run-routes.js");
  const { waitForStartReceipt } = await import("../src/task-start-receipt.js");
  const { Hono } = await import("hono");

  await ensureSchema();
  await startLaunchRequests();
  const at = new Date().toISOString();
  await db.insert(projects).values({ id: "p", name: "duet resume", repoPath: root, apiKeys: null, createdAt: at });
  const api = new Hono();
  mountTaskRunRoutes(api);
  mountGroupRoutes(api);
  mountDispatchHoldRoutes(api);

  // ── 假执行器：每起一次记下「谁、第几轮、接着哪条会话」；`hangOn` 那一句说到一半不动，等着被停 ────────────
  type Call = { who: string; prompt: string; resumed?: string; text: string };
  let calls: Call[] = [];
  let hangOn: string | null = null;
  let serial = 0;
  const label = (side: "A" | "B", prompt: string) => {
    if (prompt.includes("请你把这场讨论")) return "合稿";
    if (prompt.includes("现在是盲态开局")) return `${side}1`;
    return `${side}${/=== 你的第 (\d+) 轮 ===/.exec(prompt)?.[1] ?? `${/第 (\d+) 轮/.exec(prompt)![1]}(意见)`}`;
  };
  const fake = (side: "A" | "B") => (opts: { prompt: string; sessionId?: string }) => {
    const who = label(side, opts.prompt);
    const call: Call = { who, prompt: opts.prompt, resumed: opts.sessionId, text: `${who}#${++serial}说完` };
    calls.push(call);
    const hangs = hangOn === who;
    let end = () => {};
    const killed = new Promise<void>((resolve) => { end = resolve; });
    return {
      sessionId: opts.sessionId ?? `cli-${side}-${serial}`, commandLine: "fake",
      events: (async function* () {
        yield { kind: "text", text: hangs ? "说到一半" : call.text };
        // 有的 CLI 被停时照样按 0 收场，留下半截正文：只看退出码会把它当成说完了。
        if (hangs) await killed; else await new Promise((resolve) => setTimeout(resolve, 2));
        yield { kind: "done", exitStatus: 0 };
      })(),
      kill: () => end(), cleanup: async () => ({ kind: "empty" }),
    };
  };
  ClaudeExecutor.prototype.run = fake("A") as never;
  CodexExecutor.prototype.run = fake("B") as never;

  const transcript = (id: string) => join(root, "runs", id, "transcript.jsonl");
  const said = (id: string) => readFileSync(transcript(id), "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { speaker?: string; text?: string }).filter((row) => row.speaker === "user").map((row) => row.text);
  const status = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0]!.status;
  const until = async (ready: () => boolean | Promise<boolean>, what: string) => {
    for (let i = 0; i < 800; i++) { if (await ready()) return; await new Promise((resolve) => setTimeout(resolve, 5)); }
    assert.fail(`等不到：${what}（此刻起过 ${calls.map((call) => call.who).join(" ")}）`);
  };
  const post = async (path: string, body?: unknown) => {
    const response = await api.request(path, { method: "POST", ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.ok(response.ok, `${path} → ${response.status} ${await response.clone().text()}`);
    return response;
  };
  const resting = async (id: string, want: string, what: string) => {
    await until(async () => !isTurnClaimed(id) && await status(id) === want, `${what}：落到 ${want}，此刻 ${await status(id)}`);
  };
  const atGate = (id: string, what: string) => until(() => openGateVersion(id) !== null, `${what}：开门`);
  const seed = async (id: string, opts: { mode?: "parallel" | "serial"; gateG1?: "on" | "off"; status?: string; behind?: boolean } = {}) => {
    const { mode = "parallel", gateG1 = "off" } = opts;
    await db.insert(groups).values({ id: `g-${id}`, projectId: "p", name: id, mode, paused: false, createdAt: at } as never);
    const common = { projectId: "p", body: "", useWorktree: false, autoTitle: false, createdAt: at, updatedAt: at };
    await db.insert(tasks).values([
      { ...common, id: `boss-${id}`, title: "派活的", mode: "single", status: "done", agentType: "claude" },
      {
        ...common, id, groupId: `g-${id}`, dispatchedBy: `boss-${id}`, title: id, mode: "duet", status: opts.status ?? "backlog",
        duet: JSON.stringify({ topic: "从停下处接着谈", voiceA: "claude", voiceB: "codex", gateG1, maxRounds: 2 }),
      },
    ] as never);
    if (mode === "serial") {
      await db.insert(queueItems).values({ queueId: `q-${id}`, taskId: id, position: 0, createdAt: at } as never);
    }
    calls = [];
    hangOn = null;
  };
  const order = () => calls.map((call) => call.who);

  // ── ① 停在哪 × 怎么继续 ───────────────────────────────────────────────────
  type Way = { name: string; mode?: "serial"; pause: (id: string) => Promise<unknown>; go: (id: string) => Promise<unknown> };
  const ways: Way[] = [
    { name: "手点继续", pause: (id) => post(`/groups/g-${id}/pause`), go: (id) => post(`/tasks/${id}/run`) },
    { name: "并行分组继续", pause: (id) => post(`/groups/g-${id}/pause`), go: (id) => post(`/groups/g-${id}/run`) },
    { name: "串行分组继续", mode: "serial", pause: (id) => post(`/groups/g-${id}/pause`), go: (id) => post(`/groups/g-${id}/run`) },
    { name: "接着跑", pause: (id) => post(`/tasks/boss-${id}/dispatched/hold`), go: (id) => post(`/tasks/boss-${id}/dispatched/release`) },
  ];
  const NOTE = "补上风险";
  const points = [
    { name: "开场", hang: "B1", before: ["A1", "B1"], after: ["B1", "A2", "B2", "合稿"] },
    { name: "第 2 轮先说的那位", hang: "A2", before: ["A1", "B1", "A2"], after: ["A2", "B2", "合稿"] },
    { name: "第 2 轮后说的那位", hang: "B2", before: ["A1", "B1", "A2", "B2"], after: ["B2", "合稿"] },
    { name: "合稿", hang: "合稿", before: ["A1", "B1", "A2", "B2", "合稿"], after: ["合稿"] },
    { name: "回炉先说的那位", note: true, hang: "A3(意见)", before: ["A3(意见)"], after: ["A3(意见)", "B3(意见)", "合稿"] },
    { name: "回炉后说的那位", note: true, hang: "B3(意见)", before: ["A3(意见)", "B3(意见)"], after: ["B3(意见)", "合稿"] },
    { name: "回炉后的合稿", note: true, hang: "合稿", before: ["A3(意见)", "B3(意见)", "合稿"], after: ["合稿"] },
  ];
  let n = 0;
  for (const way of ways) {
    for (const point of points) {
      const id = `r${n++}`;
      const where = `${point.name} × ${way.name}`;
      await seed(id, { mode: way.mode, gateG1: point.note ? "on" : "off" });
      if (!point.note) hangOn = point.hang;
      await post(`/tasks/${id}/run`);
      if (point.note) {
        await atGate(id, where);
        calls = [];
        hangOn = point.hang;
        await post(`/tasks/${id}/gate`, { kind: "inject", text: NOTE });
      }
      await until(() => order().length === point.before.length, `${where}：说到 ${point.hang}`);
      await new Promise((resolve) => setTimeout(resolve, 15)); // 同时起的另一位说完、落进记录
      assert.deepEqual([...order()].sort(), [...point.before].sort(), `${where}：前提，停在这一步`);
      const spoken = calls;
      await way.pause(id);
      await resting(id, "paused", where);
      calls = [];
      hangOn = null;
      await way.go(id);
      if (point.note) {
        await atGate(id, `${where} 继续`);
        assert.deepEqual(said(id), [NOTE], `${where}：人的话恰好谈一遍`);
        await post(`/tasks/${id}/gate`, { kind: "approve" });
      }
      await resting(id, "done", `${where} 继续`);
      assert.deepEqual(order(), point.after, `${where}：只补没说完的，按原来的先后`);
      const cut = spoken.find((call) => call.who === point.hang)!;
      assert.ok(calls[0]!.resumed, `${where}：接着原来那条会话`);
      if (cut.resumed) assert.equal(calls[0]!.resumed, cut.resumed, `${where}：接的是停下的那一条`);
      if (point.hang === "B2") assert.ok(calls[0]!.prompt.includes(spoken.find((call) => call.who === "A2")!.text), `${where}：听的是对方这一轮说完的话`);
      assert.ok(!readFileSync(transcript(id), "utf8").includes("说到一半"), `${where}：半截的那一句撤掉了`);
    }
    console.log(`✓ ${way.name}：停在 ${points.length} 个地方都记成已暂停，继续后只补没说完的，走到完成`);
  }

  // ── ①′ 意见收下了、还没送到就被停 ──────────────────────────────────────────
  for (const way of ways) {
    const id = `owed${n++}`;
    await seed(id, { mode: way.mode, gateG1: "on" });
    await post(`/tasks/${id}/run`);
    await atGate(id, way.name);
    calls = [];
    // 停落在「意见落库」和「讨论者起来」之间：门一放开就按下去。
    const { freezeStartingTurn } = await import("../src/turn-lock.js");
    const gate = post(`/tasks/${id}/gate`, { kind: "inject", text: NOTE });
    await until(() => openGateVersion(id) === null, "门关上");
    const pressed = way.pause(id);
    freezeStartingTurn(id, "paused");
    await Promise.all([gate, pressed]);
    await resting(id, "paused", `${way.name}：还没送到`);
    if (order().length === 0) assert.ok(await pendingGateNote(id), `${way.name}：没送到就还欠着`);
    calls = [];
    await way.go(id);
    await atGate(id, `${way.name}：补谈`);
    assert.deepEqual([order(), said(id), await pendingGateNote(id)], [["A3(意见)", "B3(意见)", "合稿"], [NOTE], null], `${way.name}：补上欠着的那句，恰好一遍`);
    await post(`/tasks/${id}/gate`, { kind: "approve" });
    await resting(id, "done", way.name);
  }
  console.log("✓ 收下了还没送到就停：四种继续都补上那一句，恰好一遍");

  // ── ② 取消就是取消 ────────────────────────────────────────────────────────
  for (const [how, again] of [
    ["运行", (id: string) => post(`/tasks/${id}/run`)],
    ["重新排队", (id: string) => post(`/tasks/${id}/requeue`)],
  ] as const) {
    const id = `c${n++}`;
    await seed(id, { mode: "serial" });
    hangOn = "合稿";
    await post(`/tasks/${id}/run`);
    await until(() => order().includes("合稿"), "说到合稿");
    await post(`/tasks/${id}/stop`);
    await resting(id, "canceled", "停止");
    calls = [];
    hangOn = "A2";
    await again(id);
    if (how === "重新排队" && await status(id) === "backlog") await post(`/groups/g-${id}/run`);
    await until(() => order().includes("A2"), `${how}：新的一场`);
    assert.deepEqual([...order()].sort(), ["A1", "A2", "B1"], `${how}：从开场说起`);
    assert.ok(calls.slice(0, 2).every((call) => !call.resumed), `${how}：不接上一场的会话`);
    // 新的一场也停一下再继续：上一场说到过第 2 轮、合过稿，都不能算进来。
    await post(`/groups/g-${id}/pause`);
    await resting(id, "paused", how);
    const first = calls.find((call) => call.who === "B1")!.text;
    calls = [];
    hangOn = null;
    await post(`/groups/g-${id}/run`);
    await resting(id, "done", `${how} 继续`);
    assert.deepEqual(order(), ["A2", "B2", "合稿"], `${how}：接的是这一场，不是上一场`);
    assert.ok(calls[0]!.prompt.includes(first), `${how}：听的是这一场对方说的`);
  }
  console.log("✓ 取消记成已取消；再运行、重新排队是新的一场，上一场的不混进来");

  // ── ③ 从没谈过的 ──────────────────────────────────────────────────────────
  for (const mode of ["parallel", "serial"] as const) {
    const id = `new-${mode}`;
    await seed(id, { mode });
    await post(`/groups/g-${id}/run`);
    await resting(id, "done", `${mode} 分组起一场新的`);
    assert.deepEqual([...order()].sort(), ["A1", "A2", "B1", "B2", "合稿"].sort());
  }
  console.log("✓ 没谈过的讨论：并行组、串行队列都起得来");

  // ── ④ 停在门上、欠着的那句被按住 ──────────────────────────────────────────
  const opening = ["A", "B"].map((speaker) => `${JSON.stringify({ round: 1, speaker, text: `${speaker} 的方案`, exit: 0 })}\n`).join("");
  const write = (id: string, text: string) => { mkdirSync(join(root, "runs", id), { recursive: true }); writeFileSync(transcript(id), text); };
  for (const way of ways) {
    const id = `held${n++}`;
    await seed(id, { mode: way.mode, gateG1: "on", status: "awaiting_review" });
    write(id, opening);
    await db.update(tasks).set({ duetPendingNote: JSON.stringify({ id: `note-${id}`, action: { kind: "inject", text: NOTE }, actingUserId: null }) }).where(eq(tasks.id, id));
    await way.pause(id);
    if (way.name === "手点继续") continue; // 停在门上的没有「继续」可点：放行、打回、再说一句由人自己选
    await way.go(id);
    await atGate(id, `${way.name}：门上欠着的那句`);
    assert.deepEqual([order(), said(id), await pendingGateNote(id)], [["A2(意见)", "B2(意见)", "合稿"], [NOTE], null], way.name);
    await post(`/tasks/${id}/gate`, { kind: "approve" });
    await resting(id, "done", way.name);
  }
  console.log("✓ 停在门上、欠着一句被按住：放开之后接着谈");

  // ── ⑤ 暂停之后又说了一句 ──────────────────────────────────────────────────
  {
    await seed("chime", {});
    hangOn = "B1";
    await post("/tasks/chime/run");
    await until(() => order().length === 2, "开场");
    await new Promise((resolve) => setTimeout(resolve, 15));
    await post("/groups/g-chime/pause");
    await resting("chime", "paused", "开场停下");
    calls = [];
    hangOn = null;
    await post("/tasks/chime/gate", { kind: "inject", text: NOTE });
    await resting("chime", "done", "说了一句之后");
    assert.deepEqual([order(), said("chime")], [["B1", "A2(意见)", "B2(意见)", "合稿"], [NOTE]]);
    console.log("✓ 暂停之后又说了一句：先补齐没说完的，再谈这句");
  }

  // ── ⑥ 直接走到门上 ────────────────────────────────────────────────────────
  {
    await seed("straight", { gateG1: "on", status: "paused" });
    write("straight", `${opening}${JSON.stringify({ round: 2, speaker: "A", text: "甲", exit: 0 })}\n${JSON.stringify({ round: 2, speaker: "B", text: "乙", exit: 0 })}\n${JSON.stringify({ round: 2, speaker: "synthesis", text: "方案", exit: 0 })}\n`);
    let receipt: boolean | null = null;
    void waitForStartReceipt("straight", () => resumeDuet("straight", { origin: "auto" })).then((ok) => { receipt = ok; });
    await atGate("straight", "直接到门上");
    await until(() => receipt !== null, "门开着就该有回执");
    assert.deepEqual([receipt, order()], [true, []]);
    await post("/tasks/straight/gate", { kind: "approve" });
    await resting("straight", "done", "放行");
    console.log("✓ 接着谈直接走到门上：当场有回执");
  }

  // ── ⑦ 加记号之前的老记录 ──────────────────────────────────────────────────
  {
    const old = (rows: object[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
    const first = [{ round: 1, speaker: "A", text: "甲" }, { round: 1, speaker: "B", text: "乙" }];
    await seed("old-failed", { status: "failed" });
    write("old-failed", old([...first, { round: 2, speaker: "A", text: "甲二", error: "断了" }]));
    await post("/tasks/old-failed/retry");
    await resting("old-failed", "done", "老记录重试");
    assert.deepEqual(order(), ["A2", "B2", "合稿"]);
    // 说没说完认不出来的最后一轮：照一直以来的做法重来它，更早说完的不动。
    await seed("old-vague", { status: "failed" });
    write("old-vague", old([...first, { round: 2, speaker: "A", text: "甲二" }]));
    await post("/tasks/old-vague/retry");
    await resting("old-vague", "done", "老记录重试");
    assert.deepEqual(order(), ["A2", "B2", "合稿"]);
    // 已经走到头的老讨论放回待办再跑：重新开一场，不是「没什么可补、当场完成」。
    await seed("old-over");
    write("old-over", old([...first, { round: 1, speaker: "synthesis", text: "方案" }]));
    await post("/tasks/old-over/run");
    await resting("old-over", "done", "老讨论再跑");
    assert.deepEqual([...order()].sort(), ["A1", "A2", "B1", "B2", "合稿"].sort());
    // 门是为人说的那句话关的、话还没送到就停了：不当成走到了头。
    await seed("old-owed", { status: "paused" });
    write("old-owed", old([...first, { round: 1, speaker: "synthesis", text: "方案" }, { type: "duet.gate", gate: "G1", open: true }, { type: "duet.gate", gate: "G1", open: false }]));
    await db.update(tasks).set({ duetPendingNote: JSON.stringify({ id: "old-note", action: { kind: "inject", text: NOTE }, actingUserId: null }) }).where(eq(tasks.id, "old-owed"));
    await post("/tasks/old-owed/run");
    await resting("old-owed", "done", "老讨论补谈");
    assert.deepEqual([order(), said("old-owed")], [["A2(意见)", "B2(意见)", "合稿"], [NOTE]]);
    console.log("✓ 老记录：重试照旧重来最后一轮，走到头的重新开一场");
  }

  // ── ⑧ 界面那一路 ──────────────────────────────────────────────────────────
  assert.ok(readFileSync(transcript("new-parallel"), "utf8").includes('"duet.run"'), "前提：记录里有开始和收口的记号");
  assert.ok((await readDuetTurns("new-parallel")).every((turn) => turn.type !== "duet.run"), "界面读到的没有这两行");
  console.log("✓ 开始和收口的记号不进界面");
} catch (error) {
  failure = error;
} finally {
  await releaseTmpDb();
  rmSync(root, { recursive: true, force: true });
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
process.exit(0);
