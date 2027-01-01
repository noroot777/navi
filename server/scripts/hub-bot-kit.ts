// test:hub-push-bot 用的假 claude：话里写着什么它就做什么，不调模型。Bot 和它派出去的任务都由它来跑，起跑、落记录、结算、
// 叫醒走的都是真的那条链。
//
// 收到的话里最后一段 ⟦……⟧ 算数，里面一行一个动作（动作里要再带动作就写成 《……》，行写成 ；）：
//   say 一段话 · nap 毫秒 · read（动一次手）· done（交卷）· ask 一问
//   dispatch 派出去的任务的正文 · schedule 一分钟内到点要做的事 · watch 哨兵看到的那一行
// 派出去的任务有了结果来叫它：提问的转来问用户，别的先声明只是复述（recap_only），再复述一句。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BOT_ONLY_MCP_TOOLS, NAVI_MCP_TOOLS } from "@navi/shared/mcp";
import { scratch } from "./hub-test-kit.js";

const AGENT = String.raw`
const fs = require("fs"), path = require("path");
const port = () => fs.readFileSync(path.join(__dirname, "port"), "utf8").trim();
const info = () => JSON.parse(fs.readFileSync(path.join(__dirname, "info.json"), "utf8"));
const task = process.env.NAVI_TASK_ID || "none";
const streaming = process.argv.includes("--input-format");
const out = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (text) => out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
let calls = 0, started = false, live = 0, buf = "";
async function tool(name, input) {
  const id = "tu-" + process.pid + "-" + ++calls;
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
  await nap(50);
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "好" }] } });
}
async function post(at, body, direction) {
  const reply = await fetch("http://127.0.0.1:" + port() + "/api" + at, {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", "x-navi-client": "mcp", "x-navi-source-task-id": task, "x-navi-turn-token": process.env.NAVI_TURN_TOKEN || "", ...(direction ? { "x-navi-direction-token": direction } : {}) },
  });
  const text = await reply.text();
  fs.appendFileSync(path.join(__dirname, "agent.log"), "POST " + at + " " + reply.status + " " + text.slice(0, 300) + "\n");
  return reply.ok ? JSON.parse(text || "null") : null;
}
const nested = (text) => text.replace(/《/g, "⟦").replace(/》/g, "⟧").replace(/；/g, "\n");
const ACTIONS = {
  say: async (text) => say(text + "\n\n"),
  nap: (text) => nap(Number(text)),
  read: () => tool("Read", { file_path: "/repo/README.md" }),
  done: async (_, direction) => { await tool("mcp__navi__complete_task", {}); await post("/tasks/" + task + "/complete", {}, direction); },
  ask: async (question, direction) => { await tool("mcp__navi__ask_question", { question }); await post("/tasks/" + task + "/ask", { question }, direction); },
  dispatch: async (body, direction) => { await tool("mcp__navi__dispatch_task", {}); await post("/bot-turn/dispatch", { projectId: info().project, title: info().title, body: nested(body), directionToken: direction, review: "none" }, direction); },
  schedule: async (message, direction) => { await tool("mcp__navi__create_schedule", {}); await post("/bot-turn/schedules", { kind: "once", at: new Date(Date.now() + 2000).toISOString(), message: nested(message) }, direction); },
  watch: async (line, direction) => { await tool("mcp__navi__start_monitor", {}); await post("/tasks/" + task + "/monitors", { command: "sleep 1; echo '" + nested(line) + "'", description: "盯一下" }, direction); },
};
async function turn(text) {
  const mine = ++live;
  fs.appendFileSync(path.join(__dirname, "agent.log"), "=== " + task + "\n" + text.slice(-2500) + "\n");
  const direction = [...text.matchAll(/directionToken\W{1,8}([\w-]{8,})/g)].at(-1)?.[1];
  if (!started) out({ type: "system", subtype: "init", session_id: "fake-" + task, mcp_servers: [{ name: "navi", status: "connected" }], tools: ["Bash", "Read", "Edit", ...TOOLS] });
  started = true;
  const order = [...text.matchAll(/⟦([^⟧]*)⟧/g)].at(-1), report = text.lastIndexOf("派出的任务有了结果");
  if (report >= 0 && report > (order ? order.index : -1)) {
    const asked = /· 提问/.test(text.slice(report));
    if (!asked) await tool("mcp__navi__recap_only", {});
    say(asked ? "它停下来问按钮用哪个颜色，红的还是蓝的？\n" : "那条做完了，去看看吧。\n");
  }
  else if (!order) say("收到。\n");
  else for (const line of order[1].split("\n").map((one) => one.trim()).filter(Boolean)) {
    const cut = line.indexOf(" "), name = cut < 0 ? line : line.slice(0, cut);
    await ACTIONS[name](cut < 0 ? "" : line.slice(cut + 1).replace(/\\n/g, "\n"), direction);
    if (mine !== live) return;
  }
  out({ type: "result", subtype: "success", session_id: "fake-" + task });
  if (!streaming) process.exit(0);
  setTimeout(() => { if (mine === live) process.exit(0); }, 200);
}
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let at; streaming && (at = buf.indexOf("\n")) >= 0;) {
    const line = buf.slice(0, at); buf = buf.slice(at + 1);
    let message; try { message = JSON.parse(line); } catch { continue; }
    if (message.type === "control_request") {
      out({ type: "control_response", response: { subtype: "success", request_id: message.request_id } });
      if (message.request?.subtype !== "interrupt") continue;
      live++; out({ type: "result", subtype: "error_during_execution", session_id: "fake-" + task, is_error: true, result: "interrupted" });
      setTimeout(() => process.exit(0), 100);
    } else if (message.type === "user") void turn([message.message.content].flat().map((part) => part.text ?? (typeof part === "string" ? part : "")).join(""));
  }
});
process.stdin.on("end", () => { if (!streaming) void turn(buf); });
`;

/** 给一台本机铺一个假 claude。起好了把端口、项目告诉它。 */
export function stageAgent(label: string) {
  const bin = join(scratch, `${label}-bin`);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "agent.cjs"), `if (process.argv.includes("--version")) { console.log("2.1.0 (Claude Code)"); process.exit(0); }\nconst TOOLS = ${JSON.stringify([...NAVI_MCP_TOOLS, ...BOT_ONLY_MCP_TOOLS].map((name) => `mcp__navi__${name}`))};\n${AGENT}`);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(bin, "agent.cjs"))} "$@"\n`, { mode: 0o755 });
  return {
    // 没有 SHELL 时 macOS 的 bash 会去查用户信息，在 Bot 哨兵的沙箱里一查就崩；真用的时候登录会话都带着它。
    env: { SHELL: "/bin/sh", PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, NAVI_TEST_AGENT_BIN: bin, NAVI_RUNS_DIR: join(scratch, `${label}-data`, "runs") },
    log: join(bin, "agent.log"),
    ready(port: number, project: string, title: string) {
      writeFileSync(join(bin, "port"), String(port));
      writeFileSync(join(bin, "info.json"), JSON.stringify({ project, title }));
    },
  };
}
