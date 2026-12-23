// 工具参数的长度闸(executors/tool-detail.ts):收短之后仍是完整 JSON,短字段和路径一个字不动。
// 起因:claude 用 heredoc 写脚本的长命令,整串 JSON 被从尾巴切掉,执行过程里只剩「参数被截断」。
import "./isolated-data.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { AgentEvent } from "@navi/shared";
import { parseClaudeStream } from "../src/executors/claude.js";
import { ClaudeChildActivity, CodexChildActivity } from "../src/executors/native-agent-activity.js";
import { MAX_TOOL_DETAIL, toolDetail } from "../src/executors/tool-detail.js";

const parsed = (detail: string | undefined) => {
  assert.ok(detail && detail.length <= MAX_TOOL_DETAIL, `收到上限以内:${detail?.length}`);
  return JSON.parse(detail) as any;
};

const command = `cat > /tmp/fix.py <<'EOF'\n${"print(\"你好\")\n".repeat(400)}EOF`;
const bash = { command, description: "改字号", timeout: 600_000 };
const checkBash = (detail: string | undefined) => {
  const got = parsed(detail);
  assert.ok(got.command.startsWith("cat > /tmp/fix.py <<'EOF'\n") && got.command.endsWith("…"));
  assert.deepEqual([got.description, got.timeout], ["改字号", 600_000]);
};

// ① 没超的原样;空的不报。
assert.equal(toolDetail({ command: "ls" }), '{"command":"ls"}');
assert.equal(toolDetail(undefined), undefined);
assert.equal(toolDetail("npm test"), "npm test");

// ② 正文收短、其余保留,而且尽量用满上限(不为了省事砍掉一半)。
checkBash(toolDetail(bash));
assert.ok(toolDetail(bash)!.length > MAX_TOOL_DETAIL - 20, `没用满:${toolDetail(bash)!.length}`);

// ③ 路径在正文后面、正文满是要转义的字符:路径完整。
const deep = `/repo/${"nested/".repeat(30)}alpha.ts`;
assert.equal(parsed(toolDetail({ content: "\n".repeat(5000), file_path: deep })).file_path, deep);

// ④ 参数报成一段 JSON 文本的,拆回结构再收;纯文本命令照头截(`[ -f x ]` 不是 JSON)。
checkBash(toolDetail(JSON.stringify(bash)));
const shell = `[ -f x ] && ${"y".repeat(3000)}`;
assert.equal(toolDetail(shell), `${shell.slice(0, MAX_TOOL_DETAIL - 1)}…`);

// ⑤ emoji 不从中间劈开。
assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(parsed(toolDetail({ text: "😀".repeat(2000) })).text));
assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(parsed(toolDetail({ text: `a${"😀".repeat(2000)}` })).text));

// ⑥ 收到底也放不下的:整串截,不超上限。
assert.equal(toolDetail({ rows: Array.from({ length: 2000 }, (_, n) => n) })!.length, MAX_TOOL_DETAIL);

// ⑦ 接线:claude 主会话、claude 子智能体、codex 改动清单。
const child = spawn(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { stdio: ["pipe", "pipe", "pipe"] });
const message = { content: [{ type: "tool_use", id: "t1", name: "Bash", input: bash }] };
child.stdin.end(`${JSON.stringify({ type: "assistant", message })}\n`);
const events: AgentEvent[] = [];
for await (const event of parseClaudeStream(child)) events.push(event);
const main = events.find((event) => event.kind === "tool" && event.name === "Bash");
checkBash(main?.kind === "tool" ? main.detail : undefined);

const inner = (list: AgentEvent[]) => {
  for (const event of list)
    if (event.kind === "tool" && event.nativeWork?.type === "activity" && event.nativeWork.event.kind === "tool") return event.nativeWork.event.detail;
  return undefined;
};
checkBash(inner(new ClaudeChildActivity().message({ type: "assistant", parent_tool_use_id: "p", message })));

const changes = ["a.ts", "b.ts"].map((name) => ({ path: `/repo/${name}`, kind: { type: "update" }, diff: "+x\n".repeat(2000) }));
const edited = parsed(inner(new CodexChildActivity().notification("item/started", { threadId: "c", item: { id: "i", type: "fileChange", changes } })));
assert.deepEqual(edited.map((one: any) => [one.path, one.kind.type]), [["/repo/a.ts", "update"], ["/repo/b.ts", "update"]]);

console.log("tool-detail ok");
