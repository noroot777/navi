// agy(Antigravity CLI)stream-json 解析器的工具事件、token 用量、输出速度与上下文水位。
//
// 真起假 agy 进程,覆盖:
// ① 工具事件形状(MCP 外壳拆包、1500 字参数上限、超长正文保路径与 JSON 完整性);
// ② 多步续聊回合的用量汇总(单步增量累加、input 不减 cache_read、思考 token 透传、重复 DONE 去重、
//    checkpoint 计入用量但不拉偏输出速度也不覆盖上下文水位、绝不拿多轮累计 result.usage 或含工具耗时的
//    result.duration_seconds 冒充单轮数据);
// ③ 无 step usage 时的单轮兜底与多轮拒估、无 result 中断时补发已完成步骤用量、以及服务端增量记账口径。
import "./isolated-data.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@navi/shared";
import { isTokenUsage, outputRate } from "@navi/shared/usage";

// 先导 claude 执行器:catalog ↔ executors/claude.ts 有一条既有的循环依赖,从别处进去会在
// catalog/claude.ts 读到还没初始化的解析器(同 test-agent-image-stream.ts)。
await import("../src/executors/claude.js");
const { GenericCliExecutor } = await import("../src/executors/generic.js");
const { antigravitySpec } = await import("../src/executors/catalog/antigravity.js");
const { usageAccountingFor } = await import("../src/usage.js");

const root = mkdtempSync(join(tmpdir(), "navi-agy-stream-"));
const conversation = "5647a5e0-ada4-4d7a-a002-348d6bfadbf5";
const step = (index: number, state: string, info: Record<string, unknown>) => ({
  event: "step_update",
  step_update: { conversation_id: conversation, step_index: index, state, step_type: "tool", tool_name: info.name, tool_info: info },
});
const deep = (name: string) => `/repo/${"nested/".repeat(30)}${name}`;
const longCommand = `echo ${"x".repeat(600)}`;
const mcp = { name: "call_mcp_tool", parameters: { Arguments: { taskId: "t1", directionToken: "d1" }, ServerName: "navi", ToolName: "complete_task" } };
const lines = [
  { event: "init", conversation_id: conversation, init: { cwd: root, model: "gemini-4-neon-high" } },
  step(1, "ACTIVE", { name: "read_file", parameters: { Path: "/repo/src/main.rs", StartLine: 1, EndLine: 40 } }),
  step(1, "DONE", { name: "read_file", parameters: { Path: "/repo/src/main.rs", StartLine: 1, EndLine: 40 }, output: "40 lines" }),
  step(2, "ACTIVE", { name: "run_command", parameters: { CommandLine: longCommand } }),
  step(3, "ACTIVE", mcp),
  step(3, "DONE", { ...mcp, output: "ok" }),
  // 拆不开的(缺 ToolName)原样往下传,别把它弄丢。
  step(4, "ACTIVE", { name: "call_mcp_tool", parameters: { ServerName: "kb" } }),
  step(6, "ACTIVE", { name: "write_file", parameters: { Content: "x".repeat(1700), Path: "/repo/src/alpha.ts" } }),
  step(7, "ACTIVE", { name: "edit_file", parameters: { NewString: "y".repeat(1700), OldString: "z".repeat(1700), Path: "/repo/src/gamma.ts" } }),
  // 审查第 2 轮的复现:深目录(两条路径 220 多字)+ 满是换行的正文(转义后长度翻倍)。
  step(8, "ACTIVE", { name: "edit_file", parameters: { NewString: "\n".repeat(1700), OldString: "\n".repeat(1700), Path: deep("alpha.ts") } }),
  step(9, "ACTIVE", { name: "edit_file", parameters: { NewString: "\n".repeat(1700), OldString: "\n".repeat(1700), Path: deep("beta.ts") } }),
  // 任意层级、数组里的路径同样不动。
  step(10, "ACTIVE", { name: "read_many", parameters: { Note: "n".repeat(3000), Targets: [{ FilePath: deep("one.ts") }], Paths: [deep("two.ts")] } }),
  { event: "step_update", step_update: { conversation_id: conversation, step_index: 5, state: "DONE", step_type: "agent_response", text_delta: "完成" } },
  { event: "result", result: { conversation_id: conversation, status: "SUCCESS", response: "完成" } },
];
const runStub = async (name: string, payloadLines: unknown[]): Promise<AgentEvent[]> => {
  const script = join(root, `${name}.mjs`);
  writeFileSync(script, payloadLines.map((line) => `process.stdout.write(${JSON.stringify(JSON.stringify(line) + "\n")});`).join("\n"));
  const executor = new GenericCliExecutor({
    ...antigravitySpec,
    bins: ["node"],
    exec: { ...antigravitySpec.exec, baseArgs: [script], prompt: { via: "arg" } },
  });
  const events: AgentEvent[] = [];
  for await (const event of executor.run({ cwd: root, prompt: "noop", trace: undefined } as never).events) events.push(event);
  return events;
};

try {
  // ── ① 工具事件形状（无 usage 字段的老流不发 usage / context）
  const events = await runStub("agy-tools", lines);
  const tools = events.flatMap((event) => (event.kind === "tool" ? [{ name: event.name, detail: event.detail }] : []));

  assert.deepEqual(tools[0], { name: "read_file", detail: JSON.stringify({ Path: "/repo/src/main.rs", StartLine: 1, EndLine: 40 }) }, "同一次调用 ACTIVE/DONE 只记一条");
  assert.equal(tools[1]!.name, "run_command");
  assert.equal(tools[1]!.detail, JSON.stringify({ CommandLine: longCommand }), "600 来字的命令不该被截断");
  assert.deepEqual(tools[2], { name: "mcp__navi__complete_task", detail: JSON.stringify({ taskId: "t1", directionToken: "d1" }) }, "MCP 外壳要拆开");
  assert.deepEqual(tools[3], { name: "call_mcp_tool", detail: JSON.stringify({ ServerName: "kb" }) }, "拆不开的原样留着");
  for (const [index, path] of [[4, "/repo/src/alpha.ts"], [5, "/repo/src/gamma.ts"], [6, deep("alpha.ts")], [7, deep("beta.ts")]] as const) {
    const detail = tools[index]!.detail!;
    assert.ok(detail.length <= 1500, `超长参数收到上限以内:${detail.length}`);
    const parsed = JSON.parse(detail) as Record<string, unknown>; // 收短后仍是完整 JSON
    assert.equal(parsed.Path, path, "路径一个字都不能动");
  }
  const nested = JSON.parse(tools[8]!.detail!) as { Note: string; Targets: { FilePath: string }[]; Paths: string[] };
  assert.equal(nested.Targets[0]!.FilePath, deep("one.ts"));
  assert.deepEqual(nested.Paths, [deep("two.ts")]);
  assert.ok(nested.Note.endsWith("…") && tools[8]!.detail!.length <= 1500, "正文照样收短");
  assert.equal(tools.length, 9);
  assert.ok(events.some((event) => event.kind === "session" && event.cliSessionId === conversation));
  assert.equal(events.some((event) => event.kind === "usage" || event.kind === "context"), false, "没有 usage 字段时不发空账");
  assert.equal(events.at(-1)?.kind, "done");

  // ── ② agy 1.6.5 多步续聊回合（含工具调用、缓存命中、思考、重复 DONE、checkpoint 与跨轮累计 result）
  const turn2Events = await runStub("agy-usage-turn2", [
    { event: "init", conversation_id: conversation, init: { cwd: root, permission_mode: "always-proceed" } },
    { event: "step_update", step_update: { conversation_id: conversation, step_index: 2, state: "DONE", step_type: "user_input" } },
    { event: "step_update", step_update: { conversation_id: conversation, step_index: 4, state: "DONE", step_type: "agent_response", duration_seconds: 3.947439, usage: { input_tokens: 16850, output_tokens: 107, thinking_tokens: 60, cache_read_tokens: 0, total_tokens: 16957 } } },
    { event: "step_update", step_update: { conversation_id: conversation, step_index: 5, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "sleep 2" } } } },
    { event: "step_update", step_update: { conversation_id: conversation, step_index: 5, state: "DONE", step_type: "tool", tool_name: "run_command", duration_seconds: 2.486265, tool_info: { name: "run_command", parameters: { CommandLine: "sleep 2" }, output: "ok" } } },
    { event: "step_update", step_update: { conversation_id: conversation, step_index: 6, state: "ACTIVE", step_type: "agent_response", text_delta: "ALL_DONE" } },
    { event: "step_update", step_update: { conversation_id: conversation, step_index: 6, state: "DONE", step_type: "agent_response", text_delta: "\n", duration_seconds: 2.901756, usage: { input_tokens: 2190, output_tokens: 23, thinking_tokens: 19, cache_read_tokens: 14803, total_tokens: 2213 } } },
    // 重复 DONE 不得重复计入用量或速度
    { event: "step_update", step_update: { conversation_id: conversation, step_index: 6, state: "DONE", step_type: "agent_response", duration_seconds: 2.901756, usage: { input_tokens: 2190, output_tokens: 23, thinking_tokens: 19, cache_read_tokens: 14803, total_tokens: 2213 } } },
    // checkpoint 计入本轮用量，但不进主模型输出速度，也不覆盖上下文水位
    { event: "step_update", step_update: { conversation_id: conversation, step_index: 7, state: "DONE", step_type: "checkpoint", duration_seconds: 0.53, usage: { input_tokens: 116, output_tokens: 7, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 123 } } },
    // 子智能体步骤（若将来流出）计入本轮用量，但不混入主模型输出速度、不覆盖主对话上下文水位，也不跟主步骤编号冲突
    { event: "step_update", step_update: { conversation_id: "sub-conv-1", step_index: 6, state: "DONE", step_type: "agent_response", duration_seconds: 10.0, usage: { input_tokens: 300, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 200, total_tokens: 310 } } },
    // result 是整条会话跨轮累计值（含第 1 轮与两轮间等待），不得覆盖单轮汇总
    { event: "result", result: { conversation_id: conversation, status: "SUCCESS", response: "ALL_DONE\n", duration_seconds: 33.102335, num_turns: 2, usage: { input_tokens: 36495, output_tokens: 157, thinking_tokens: 97, cache_read_tokens: 14803, total_tokens: 36652 } } },
  ]);
  const usageEvents = turn2Events.filter((e): e is Extract<AgentEvent, { kind: "usage" }> => e.kind === "usage");
  const contextEvents = turn2Events.filter((e): e is Extract<AgentEvent, { kind: "context" }> => e.kind === "context");
  assert.equal(usageEvents.length, 1, "每回合只发一条 usage");
  const u = usageEvents[0]!.usage;
  assert.equal(isTokenUsage(u), true, "usage 必须通过 shared 严格结构校验");
  assert.deepEqual(u, {
    input: 16850 + 2190 + 116 + 300,
    output: 107 + 23 + 7 + 10,
    cacheRead: 14803 + 200,
    cacheWrite: 0,
    reasoning: 60 + 19 + 5,
    costUsd: null,
    turns: 1,
    timed: { output: 107 + 23, ms: 3947 + 2902 },
  });
  const rate = outputRate(u);
  assert.ok(rate !== null && Math.abs(rate - (130 * 1000) / 6849) < 0.01, `输出速度只按主对话 agent_response 耗时计算: ${rate}`);
  assert.equal(contextEvents.length, 1, "发一条最新主对话上下文水位");
  assert.deepEqual(contextEvents[0]!.context, {
    used: 2190 + 14803,
    window: null,
    windowEstimated: false,
  }, "水位取主对话最近一次 agent_response 的 input+cache_read，不被 checkpoint 或子智能体覆盖");
  assert.deepEqual(usageAccountingFor("antigravity", conversation), { kind: "incremental" }, "antigravity 产出单轮增量，走 incremental 记账");

  // ── ③ 仅 result.usage 兜底：只认明确首轮（num_turns === 1），缺失/非法/多轮一律拒估
  const singleFallback = await runStub("agy-usage-single-fallback", [
    { event: "init", conversation_id: conversation, init: { cwd: root } },
    { event: "result", result: { conversation_id: conversation, status: "SUCCESS", response: "ok", duration_seconds: 8.5, num_turns: 1, usage: { input_tokens: 1000, output_tokens: 50, thinking_tokens: 20, cache_read_tokens: 500, total_tokens: 1050 } } },
  ]);
  const singleUsage = singleFallback.filter((e): e is Extract<AgentEvent, { kind: "usage" }> => e.kind === "usage");
  assert.equal(singleUsage.length, 1);
  assert.deepEqual(singleUsage[0]!.usage, {
    input: 1000,
    output: 50,
    cacheRead: 500,
    cacheWrite: 0,
    reasoning: 20,
    costUsd: null,
    turns: 1,
  }, "单轮 result.usage 兜底不带 timed");
  assert.equal(singleFallback.some((e) => e.kind === "context"), false, "result.usage 可能是多步之和，不冒充水位");

  for (const [label, extra] of [
    ["multi", { num_turns: 2 }],
    ["missing", {}],
    ["null", { num_turns: null }],
    ["zero", { num_turns: 0 }],
    ["negative", { num_turns: -1 }],
    ["string", { num_turns: "1" }],
  ] as const) {
    const rejected = await runStub(`agy-usage-reject-${label}`, [
      { event: "init", conversation_id: conversation, init: { cwd: root } },
      { event: "result", result: { conversation_id: conversation, status: "SUCCESS", response: "ok", duration_seconds: 30, ...extra, usage: { input_tokens: 9000, output_tokens: 300, thinking_tokens: 100, cache_read_tokens: 5000, total_tokens: 9300 } } },
    ]);
    assert.equal(rejected.some((e) => e.kind === "usage"), false, `缺单步 usage 且 num_turns=${label} 时不把累计值当单轮记账`);
  }

  // ── ④ 中途退出未收到 result：已完成步骤的实耗用量照样补发
  const aborted = await runStub("agy-usage-no-result", [
    { event: "init", conversation_id: conversation, init: { cwd: root } },
    { event: "step_update", step_update: { conversation_id: conversation, step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "半句", duration_seconds: 2.0, usage: { input_tokens: 4000, output_tokens: 80, thinking_tokens: 30, cache_read_tokens: 1000, total_tokens: 4080 } } },
  ]);
  const abortedUsage = aborted.filter((e): e is Extract<AgentEvent, { kind: "usage" }> => e.kind === "usage");
  const abortedContext = aborted.filter((e): e is Extract<AgentEvent, { kind: "context" }> => e.kind === "context");
  assert.equal(abortedUsage.length, 1);
  assert.deepEqual(abortedUsage[0]!.usage, {
    input: 4000,
    output: 80,
    cacheRead: 1000,
    cacheWrite: 0,
    reasoning: 30,
    costUsd: null,
    turns: 1,
    timed: { output: 80, ms: 2000 },
  });
  assert.deepEqual(abortedContext[0]!.context, { used: 5000, window: null, windowEstimated: false });

  console.log("agy-stream ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
