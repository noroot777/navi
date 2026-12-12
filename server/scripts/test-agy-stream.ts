// agy(Antigravity CLI)stream-json 解析器的工具事件形状。
//
// 真起一个假 agy 进程,吐 1.5.x 实测的那几种 step_update 行,看解析器交给下游的 tool 事件:
// ① MCP 调用的外壳 `call_mcp_tool {ServerName, ToolName, Arguments}` 要拆成 `mcp__<服务>__<工具>`
//    + 参数本身 —— 原样往下传,执行过程里整条只剩「调用 call_mcp_tool」;
// ② 参数上限跟 claude 一样是 1500 字,不能 300 字就截掉(MCP 参数、长命令常常超过 300);
// ③ 超长时先收短大正文,路径这类短字段原样留着、JSON 保持完整 —— 写文件的 Content、改文件的
//    OldString 排在 Path 前面,整串从尾巴截一刀,路径就没了(审查第 1 轮 R1)。
import "./isolated-data.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@navi/shared";

// 先导 claude 执行器:catalog ↔ executors/claude.ts 有一条既有的循环依赖,从别处进去会在
// catalog/claude.ts 读到还没初始化的解析器(同 test-agent-image-stream.ts)。
await import("../src/executors/claude.js");
const { GenericCliExecutor } = await import("../src/executors/generic.js");
const { antigravitySpec } = await import("../src/executors/catalog/antigravity.js");

const root = mkdtempSync(join(tmpdir(), "navi-agy-stream-"));
const conversation = "5647a5e0-ada4-4d7a-a002-348d6bfadbf5";
const step = (index: number, state: string, info: Record<string, unknown>) => ({
  event: "step_update",
  step_update: { conversation_id: conversation, step_index: index, state, step_type: "tool", tool_name: info.name, tool_info: info },
});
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
  { event: "step_update", step_update: { conversation_id: conversation, step_index: 5, state: "DONE", step_type: "agent_response", text_delta: "完成" } },
  { event: "result", result: { conversation_id: conversation, status: "SUCCESS", response: "完成" } },
];
const script = join(root, "agy-stub.mjs");
writeFileSync(script, lines.map((line) => `process.stdout.write(${JSON.stringify(JSON.stringify(line) + "\n")});`).join("\n"));

try {
  const executor = new GenericCliExecutor({
    ...antigravitySpec,
    bins: ["node"],
    exec: { ...antigravitySpec.exec, baseArgs: [script], prompt: { via: "arg" } },
  });
  const events: AgentEvent[] = [];
  for await (const event of executor.run({ cwd: root, prompt: "noop", trace: undefined } as never).events) events.push(event);
  const tools = events.flatMap((event) => (event.kind === "tool" ? [{ name: event.name, detail: event.detail }] : []));

  assert.deepEqual(tools[0], { name: "read_file", detail: JSON.stringify({ Path: "/repo/src/main.rs", StartLine: 1, EndLine: 40 }) }, "同一次调用 ACTIVE/DONE 只记一条");
  assert.equal(tools[1]!.name, "run_command");
  assert.equal(tools[1]!.detail, JSON.stringify({ CommandLine: longCommand }), "600 来字的命令不该被截断");
  assert.deepEqual(tools[2], { name: "mcp__navi__complete_task", detail: JSON.stringify({ taskId: "t1", directionToken: "d1" }) }, "MCP 外壳要拆开");
  assert.deepEqual(tools[3], { name: "call_mcp_tool", detail: JSON.stringify({ ServerName: "kb" }) }, "拆不开的原样留着");
  for (const [index, path] of [[4, "/repo/src/alpha.ts"], [5, "/repo/src/gamma.ts"]] as const) {
    const detail = tools[index]!.detail!;
    assert.ok(detail.length <= 1500, `超长参数收到上限以内:${detail.length}`);
    const parsed = JSON.parse(detail) as Record<string, unknown>; // 收短后仍是完整 JSON
    assert.equal(parsed.Path, path, "大正文排在前面,路径也得原样留着");
  }
  assert.equal(tools.length, 6);
  assert.ok(events.some((event) => event.kind === "session" && event.cliSessionId === conversation));
  assert.equal(events.at(-1)?.kind, "done");
  console.log("agy-stream ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
