import assert from "node:assert/strict";
import { appendExecutionEvent, hasMoreThanSummary, shortenPath, traceSummary } from "@navi/shared/conversation/executionTrace";
import { describeTool, joinVerb } from "@navi/shared/conversation/toolPhrase";
import { pastSummary } from "@navi/shared/conversation/executionWords";

const tool = (label, detail) => ({ kind: "tool", label, detail });

// claude:detail 是 tool_use.input 的 JSON —— 展开后要当场看见命令,而不是「Bash」。
assert.equal(traceSummary(tool("Bash", JSON.stringify({ command: "npm -w web run build", description: "构建前端" }))), "npm -w web run build");
assert.equal(traceSummary(tool("Read", JSON.stringify({ file_path: "/Users/example/code/navi/server/src/debate/index.ts" }))), "…/debate/index.ts");
assert.equal(traceSummary(tool("Read", JSON.stringify({ file_path: "server/src/db.ts" }))), "server/src/db.ts"); // 短路径不缩
assert.equal(traceSummary(tool("Grep", JSON.stringify({ pattern: "ExecutionDetails", path: "web/src" }))), "ExecutionDetails");
assert.equal(traceSummary(tool("Glob", JSON.stringify({ pattern: "**/*.tsx" }))), "**/*.tsx");
assert.equal(traceSummary(tool("WebFetch", JSON.stringify({ url: "https://example.com/a", prompt: "读它" }))), "https://example.com/a");
assert.equal(traceSummary(tool("WebSearch", JSON.stringify({ query: "claude code" }))), "claude code");
assert.equal(traceSummary(tool("Task", JSON.stringify({ subagent_type: "Explore", description: "找工具渲染点", prompt: "很长的 prompt" }))), "找工具渲染点");
assert.equal(traceSummary(tool("Edit", JSON.stringify({ file_path: "a.ts", old_string: "x", new_string: "y" }))), "a.ts");

// 命令里的换行折成一行,别把折叠块撑成一段代码。
assert.equal(traceSummary(tool("Bash", JSON.stringify({ command: "cd /tmp\nls -la" }))), "cd /tmp ls -la");

// TodoWrite 的 input 里没有一句「在干什么」:取正在做的那条。
const todos = JSON.stringify({ todos: [
  { content: "写组件", activeForm: "写组件中", status: "completed" },
  { content: "接辩论", activeForm: "接入辩论表面", status: "in_progress" },
] });
assert.equal(traceSummary(tool("TodoWrite", todos)), "接入辩论表面（共 2 项）");

// 老记录里执行器把超长 input 整串截断过(到 1500 字加省略号),
// 半截 JSON 解析必然失败 —— 仍要能取出命令,不能退回空白。
const truncated = `{"command":"grep -rn \\"ExecutionDetails\\" web/src","descripti`;
assert.equal(traceSummary(tool("Bash", truncated)), 'grep -rn "ExecutionDetails" web/src');

// codex:detail 是纯文本(exec 给命令原文、edit 给路径)。
assert.equal(traceSummary(tool("exec", "bash -lc 'npm test'")), "bash -lc 'npm test'");
assert.equal(traceSummary(tool("edit", "/Users/example/code/navi/web/src/lib/executionTrace.ts")), "…/lib/executionTrace.ts");
// server 跑在 Windows 上时,同一个 edit 报上来的是盘符路径。纯文本这条路曾经只认 `/`,
// 于是整条 `C:\...` 糊在行内摘要里,而包在 JSON 里的同一个路径是缩过的 —— 同一份 trace
// 两种长相。JSON 与纯文本两条路都钉在这里。
const winPath = "C:\\Users\\example\\code\\navi\\server\\src\\db\\index.ts";
assert.equal(traceSummary(tool("edit", winPath)), "…\\db\\index.ts");
assert.equal(traceSummary(tool("Edit", JSON.stringify({ file_path: winPath }))), "…\\db\\index.ts");
// 带空格的命令原文照旧当命令,不因为里面有反斜杠就被当成路径切掉。
assert.equal(traceSummary(tool("exec", 'cmd /c dir C:\\Users')), "cmd /c dir C:\\Users");

// 认不出的形状不能报错,也不能吐 undefined:退回原文/空串。
assert.equal(traceSummary(tool("Wat", JSON.stringify({ foo: 12, bar: "值" }))), "12");
assert.equal(traceSummary(tool("Wat", JSON.stringify({}))), "");
assert.equal(traceSummary(tool("Wat", undefined)), "");
assert.equal(traceSummary(tool("Wat", "   ")), "");
assert.equal(traceSummary(tool("Wat", "[1,2,3]")), "[1,2,3]");

// 思考/异常:label 是分类,detail 才是内容。
assert.equal(traceSummary({ kind: "thinking", label: "思考过程", detail: "先看\n再改" }), "先看 再改");
assert.equal(traceSummary({ kind: "error", label: "boom", detail: "stack" }), "stack");

// 超长摘要截断,别把一行撑爆。
const long = traceSummary(tool("Bash", JSON.stringify({ command: "x".repeat(600) })));
assert.ok(long.length <= 220 && long.endsWith("…"));

// 行内已经把 detail 说完时,这行不该再做成可展开的(点开只是同一句话)。
assert.equal(hasMoreThanSummary(tool("exec", "ls -la"), "ls -la"), false);
assert.equal(hasMoreThanSummary(tool("Bash", JSON.stringify({ command: "ls" })), "ls"), true);
assert.equal(hasMoreThanSummary(tool("Wat", undefined), ""), false);

assert.equal(shortenPath("index.ts"), "index.ts");
assert.equal(shortenPath("/a/b"), "/a/b");

// 思考是流式小块：相邻的合并成一行，否则 DeepSeek 那种一词一块的 reasoning 会把
// 「执行过程」刷成几百行「思考过程 The」「思考过程 output」（用户 2026-09-17 反馈）。
const think = (detail) => ({ kind: "thinking", label: "思考过程", detail });
const merged = ["The", " output", " was", " truncated"]
  .reduce((events, word) => appendExecutionEvent(events, think(word)), []);
assert.equal(merged.length, 1, "相邻思考只占一行");
assert.deepEqual(merged[0], think("The output was truncated"));
// 中间隔了工具就不是「相邻」了：思考分属两次，合并会把两段不同的思考粘成一句。
const split = [think("先看看"), tool("exec", "ls -la"), think("再改"), think("这里")]
  .reduce((events, event) => appendExecutionEvent(events, event), []);
assert.deepEqual(split.map((event) => event.detail), ["先看看", "ls -la", "再改这里"]);
// 子智能体的活动事件渲染在别处（isVisibleExecutionEvent 过滤掉），不能拿它当分隔：
// 不跳过的话主会话一段思考会被一串看不见的事件劈成几十行。
const hidden = { kind: "tool", label: "Agent", detail: "子智能体", nativeWork: { type: "activity", id: "child", event: { kind: "text", text: "x" } } };
const acrossHidden = [think("主会话在想"), hidden, think("接着想")]
  .reduce((events, event) => appendExecutionEvent(events, event), []);
assert.deepEqual(acrossHidden.map((event) => event.detail), ["主会话在想接着想", "子智能体"]);
// 原数组不被就地改写：duet 那路把它当 React state 用，就地改不会触发重渲染。
const before = [think("A")];
assert.notEqual(appendExecutionEvent(before, think("B")), before);
assert.deepEqual(before, [think("A")]);

// agy(Antigravity CLI):参数键是 PascalCase。按原样查 `path` / `command` 取不到,执行过程
// 曾经整列只剩「读」「跑」「改」,摘要还把所有文件数成「1 个」(都算成同一个空路径)。
const line = (label, input) => {
  const step = describeTool(tool(label, JSON.stringify(input)));
  return [joinVerb(step.verb, step.object), step.tail ?? "", step.kind];
};
const agyRead = { EndLine: 275, Path: "/Users/example/code/app/src/main.rs", StartLine: 255 };
assert.deepEqual(line("read_file", agyRead), ["读 /Users/example/code/app/src/main.rs", "第 255–275 行", "read"]);
assert.deepEqual(describeTool(tool("read_file", JSON.stringify(agyRead))).files, ["/Users/example/code/app/src/main.rs"], "按文件计数要拿到真路径");
assert.deepEqual(line("read_file", { EndLine: 110, Path: "a.go" }), ["读 a.go", "前 110 行", "read"]);
assert.deepEqual(line("run_command", { CommandLine: "git status" }), ["跑 git status", "", "run"]);
assert.deepEqual(line("edit_file", { Path: "src/db.rs" }), ["改 src/db.rs", "", "edit"]);
assert.deepEqual(line("write_file", { Path: "scratch/x.py" }), ["写 scratch/x.py", "", "write"]);
assert.deepEqual(line("search_web", { query: "agy cli" }), ["搜「agy cli」", "网页", "search"]);
assert.deepEqual(
  line("update_steps", { steps: [{ status: "done", title: "加类型" }, { status: "in_progress", title: "接鉴权" }] }),
  ["记待办 接鉴权（共 2 项）", "", "other"],
);
assert.deepEqual(describeTool(tool("read_file", JSON.stringify(agyRead))).fields.map(([label]) => label), ["结束行", "文件", "起始行"]);
assert.equal(traceSummary(tool("run_command", JSON.stringify({ CommandLine: "npm test" }))), "npm test");
assert.equal(traceSummary(tool("run_command", `{"CommandLine":"npm test","Cwd":"/Users/exa`)), "npm test", "截断的半截 JSON 也认 PascalCase 键");
// 服务端拆外壳之前存下的老记录:`call_mcp_tool {ServerName, ToolName, Arguments}` 也要认成那个工具。
const legacyMcp = tool("call_mcp_tool", JSON.stringify({ Arguments: { taskId: "t1", directionToken: "d" }, ServerName: "navi", ToolName: "complete_task" }));
assert.deepEqual([describeTool(legacyMcp).verb, describeTool(legacyMcp).object], ["确认完成", ""]);
const legacyKb = tool("call_mcp_tool", JSON.stringify({ Arguments: { query: "book-to-skill" }, ServerName: "kb", ToolName: "kb_search" }));
assert.deepEqual([describeTool(legacyKb).object, describeTool(legacyKb).tail], ["kb_search", "kb · book-to-skill"]);

// 被截断、连一对字段都没捞到的半截 JSON(旧版 agy 300 字上限存下的老记录):不能把
// `{"Content":"xxx…` 当成文件名去展示,也不能把几个认不出的文件并成一个来数(审查第 1 轮 R1)。
const brokenWrite = tool("write_file", `{"Content":"${"x".repeat(290)}…`);
const brokenEdit = tool("edit_file", `{"OldString":"${"z".repeat(290)}…`);
assert.deepEqual([describeTool(brokenWrite).object, describeTool(brokenWrite).files, describeTool(brokenWrite).tail], ["", [], "参数被截断"]);
assert.deepEqual([describeTool(brokenEdit).object, describeTool(brokenEdit).files], ["", []]);
assert.ok(describeTool(brokenEdit).raw?.startsWith(`{"OldString"`), "原文仍可点开看");
// 计数只数认得出的路径;认不出的说不准是不是同一个文件,不猜个数,并进「另有 N 步」(审查第 2 轮)。
assert.equal(
  pastSummary([brokenWrite, brokenEdit, tool("edit_file", JSON.stringify({ Path: "/repo/a.ts" })), tool("edit_file", JSON.stringify({ Path: "/repo/a.ts" }))]),
  "改了 1 个文件，另有 2 步",
  "认得出的同一文件去重,认不出的不算进文件数",
);
assert.equal(pastSummary([brokenWrite, brokenEdit]), "做了 2 步");
// 带 heredoc 的长命令占满整个上限、引号没闭合(claude 老记录):照样说得出命令的开头,不能只剩「参数被截断」。
const heredoc = JSON.stringify({ command: `cat > /tmp/fix.py <<'EOF'\nprint("${"x".repeat(3000)}")\nEOF`, description: "改字号" });
const cutBash = tool("Bash", `${heredoc.slice(0, 1497)}…`);
assert.deepEqual([describeTool(cutBash).object, describeTool(cutBash).tail, describeTool(cutBash).mono], ["cat > /tmp/fix.py <<'EOF' …", undefined, true]);
assert.ok(traceSummary(cutBash).startsWith("cat > /tmp/fix.py <<'EOF' print("));
// 断口落在转义中间(反斜杠、半个 \u):丢掉残缺的那一截,别的不受影响。子智能体那边的截断记号带说明。
for (const [cutAt, mark] of [["echo a\\", "…"], ["echo a\\u4f", "…"], ["echo a", "\n…（内容已截断）"], ["echo a", "..."], ["echo a", ""]])
  assert.equal(describeTool(tool("Bash", `{"command":"${cutAt}${mark}`)).object, "echo a…", JSON.stringify([cutAt, mark]));
// 断在键名上、值都闭合:不多造一个字段。
assert.deepEqual(describeTool(tool("Bash", '{"command":"ls -la","descripti…')).fields, [["命令", "ls -la"]]);
// 本来就没有对象的那几种说法(停在检查点),参数再长也不冒出「参数被截断」。
const cutPause = tool("mcp__navi__pause_task", `{"taskId":"t1","directionToken":"d","resumePrompt":"${"继续".repeat(700)}…`);
assert.equal(describeTool(cutPause).tail, undefined);
// 没闭合的路径只是一截前缀,不能当文件身份。
assert.deepEqual(describeTool(tool("Edit", '{"old_string":"a","file_path":"/repo/src/al…')).files, []);
// codex 的改动清单被 diff 占满:认得出的文件照样显示,但后面可能还有别的文件,不拿去计数。
const cutChanges = tool("edit", `${JSON.stringify([{ path: "/repo/a.ts", kind: { type: "update" }, diff: "d".repeat(3000) }]).slice(0, 1497)}…`);
assert.deepEqual([describeTool(cutChanges).verb, describeTool(cutChanges).object, describeTool(cutChanges).files], ["改", "/repo/a.ts", []]);

// 被收短过的路径(以「…」收尾)不能当文件身份:两个不同文件裁成同一截前缀会被数成一个。
const clippedA = tool("edit_file", JSON.stringify({ Path: "/repo/nested/nested/al…" }));
assert.deepEqual(describeTool(clippedA).files, []);
assert.equal(pastSummary([clippedA, clippedA, tool("edit_file", JSON.stringify({ Path: "/repo/b.ts" }))]), "改了 1 个文件，另有 2 步");
// shell 的 `{ …; }` 不是 JSON,照旧当命令。
assert.equal(describeTool(tool("exec", "{ ls; pwd; }")).object, "{ ls; pwd; }");

console.log("tool-summary ok");
