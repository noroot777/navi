// 「执行过程」里每一行的行内摘要。
//
// 折叠块展开后要**直接看见执行了什么**(命令、读的文件、搜的词),而不是一排
// 「Bash」「Read」还得再点一次才知道。难点在于 detail 的形状随执行器而异:
//   claude/qwen/qoder → JSON.stringify(tool_use.input);老记录超 1500 字会被截断成半截 JSON
//   codex             → 命令原文 / 文件路径(纯文本)
// 所以先按工具名挑字段,JSON 解析失败(截断)时从半截里捞字段,再退回首行文本。
import { NAVI_MCP_SERVER_NAMES } from "../mcp.ts";
import { isVisibleExecutionEvent } from "../native-work.ts";
import type { NativeWorkEvent } from "../index.ts";
import { mergeCompaction } from "./compaction.ts";
import type { SessionTraceEntry } from "./traceEntry.ts";

export { isVisibleExecutionEvent };

export type ExecutionEvent = {
  // notice = 过程里的一句**提示**(上游在重试、还在等回话):它跟这一轮成败正交,所以既不
  // 算异常、也不让折叠条标红,只是留在它发生的那个位置上。来源是 `level:"notice"` 的
  // error 事件(见 shared/src/events.ts)。
  kind: "tool" | "thinking" | "error" | "notice" | "plan";
  plan?: Extract<import("../index.ts").AgentEvent, { kind: "plan" }>;
  label: string;
  detail?: string;
  at?: string;
  nativeWork?: NativeWorkEvent;
  /** 出自执行过程里的哪一条记录；几条并成一步的是头一条。直播来的、展示层自己造的没有。 */
  entry?: SessionTraceEntry;
};

// 工具名(小写) → 优先展示的字段。缺省走 GENERIC_KEYS。
const KEYS_BY_TOOL: Record<string, string[]> = {
  bash: ["command"],
  shell: ["command"],
  exec: ["command"],
  bashoutput: ["bash_id", "shell_id"],
  killshell: ["shell_id"],
  read: ["file_path", "notebook_path", "path"],
  write: ["file_path", "path"],
  edit: ["file_path", "path"],
  multiedit: ["file_path", "path"],
  notebookedit: ["notebook_path", "file_path"],
  ls: ["path"],
  grep: ["pattern"],
  glob: ["pattern"],
  webfetch: ["url"],
  websearch: ["query"],
  task: ["description", "prompt"],
  agent: ["description", "prompt"],
  skill: ["skill", "command"],
  askquestion: ["question"],
  ask_question: ["question"],
};

const GENERIC_KEYS = [
  "command", "cmd", "command_line", "pattern", "query", "url", "file_path", "notebook_path",
  "path", "description", "question", "prompt", "text", "message", "content", "skill", "name",
];

/**
 * 参数键归一:小写、去掉 _ - 空格。同一个字段各家写法不一 —— claude `file_path`、opencode
 * `filePath`、agy `Path` / `CommandLine` / `StartLine` —— 按原样查只认得其中一种,其余的
 * 行内就只剩一个动词。
 */
export const paramKey = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, "");

/** 按归一后的键取参数值;同名的原样键优先。 */
export function paramOf(input: Record<string, unknown>, key: string): unknown {
  if (key in input) return input[key];
  const want = paramKey(key);
  for (const [name, value] of Object.entries(input)) if (paramKey(name) === want) return value;
  return undefined;
}

const PATH_KEYS = new Set(["filepath", "notebookpath", "path", "targetfile"]);

/**
 * agy 调 MCP 工具报的是外壳 `call_mcp_tool {ServerName, ToolName, Arguments}`。新记录在服务端
 * 已经拆成 `mcp__<服务>__<工具>`(executors/catalog/antigravity.ts),这里拆的是那之前存下的老记录。
 * 拆不开(参数被截断、字段缺失)就原样返回。
 */
export function unwrapToolCall(event: ExecutionEvent): ExecutionEvent {
  if (event.kind !== "tool" || paramKey(event.label) !== "callmcptool" || !event.detail?.trim().startsWith("{")) return event;
  let input: unknown;
  try { input = JSON.parse(event.detail); } catch { return event; }
  if (!input || typeof input !== "object" || Array.isArray(input)) return event;
  const server = paramOf(input as Record<string, unknown>, "server_name");
  const tool = paramOf(input as Record<string, unknown>, "tool_name");
  if (typeof server !== "string" || typeof tool !== "string" || !server || !tool) return event;
  const args = paramOf(input as Record<string, unknown>, "arguments");
  return { ...event, label: `mcp__${server}__${tool}`, detail: args === undefined ? undefined : JSON.stringify(args) };
}

const MAX = 220;

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function clip(text: string): string {
  return text.length > MAX ? `${text.slice(0, MAX - 1)}…` : text;
}

/**
 * 长路径只留末两段:`/Users/…/server/src/db/index.ts` → `db/index.ts`。
 *
 * 两种分隔符都认:这里的值是 agent 报上来的**本机绝对路径**,server 跑在 Windows 上
 * 时就是 `C:\repo\server\src\db\index.ts` —— 只按 `/` 切的话既切不动、又因为
 * `includes("/")` 为假直接原样返回,一整条盘符路径糊在行内摘要里。
 */
export function shortenPath(value: string): string {
  const clean = value.trim();
  if (clean.length <= 44 || !/[\\/]/.test(clean)) return clean;
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return clean;
  // 末两段用原路径里那种分隔符拼回去,免得 Windows 路径显示成半 POSIX 的混血。
  const sep = clean.includes("\\") && !clean.includes("/") ? "\\" : "/";
  return `…${sep}${parts.slice(-2).join(sep)}`;
}

function stringify(value: unknown, key: string): string {
  if (typeof value === "string") return PATH_KEYS.has(paramKey(key)) ? shortenPath(value) : collapse(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return collapse(value.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(" "));
  return "";
}

function pickFromObject(input: Record<string, unknown>, tool: string): string {
  // TodoWrite 之流:清单本身没有一句「在干什么」,取正在做的那条。agy 的 update_steps 是
  // `steps: [{title, status}]`,同一回事。
  const todos = paramOf(input, "todos") ?? (paramKey(tool) === "updatesteps" ? paramOf(input, "steps") : undefined);
  if (Array.isArray(todos) && todos.length) {
    const active = todos.find((todo: any) => todo?.status === "in_progress") ?? todos[0];
    const text = [active?.activeForm, active?.content, active?.title].find((value) => typeof value === "string") ?? "";
    return clip(text ? `${collapse(text)}（共 ${todos.length} 项）` : `${todos.length} 项`);
  }
  for (const key of [...(KEYS_BY_TOOL[tool] ?? []), ...GENERIC_KEYS]) {
    const text = stringify(paramOf(input, key), key);
    if (text) return clip(text);
  }
  for (const [key, value] of Object.entries(input)) {
    const text = stringify(value, key);
    if (text) return clip(text);
  }
  return "";
}

/** 执行器截断时补在末尾的记号。 */
const CUT_MARK = /(?:\n?…(?:（内容已截断）)?|\.\.\.)$/;

/**
 * 从半截 JSON 对象里捞字段:闭合的值原样取;最后那个没闭合的字符串取到断口为止,以「…」收尾 ——
 * 一条带 heredoc 的长命令占满了整个上限时,它的开头就是仅有的线索。
 */
export function salvageFields(raw: string): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const match of raw.matchAll(/"([\w$.-]+)"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|true|false)/g)) {
    try { input[match[1]!] ??= JSON.parse(match[2]!); } catch { input[match[1]!] ??= match[2]; }
  }
  const open = /"([\w$.-]+)"\s*:\s*"((?:[^"\\]|\\.)*\\?)$/.exec(raw.replace(CUT_MARK, ""));
  if (open) {
    // 断口可能落在转义中间(`\`、`\u4f`):只留完整的那一段。
    const whole = /^(?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*/.exec(open[2]!)![0];
    let text: string;
    try { text = JSON.parse(`"${whole}"`) as string; } catch { text = whole; }
    if (text) input[open[1]!] ??= `${text}…`;
  }
  return input;
}

/** 一行执行事件的行内摘要;拿不出更好的就返回空串(此时只显示工具名)。 */
export function traceSummary(raw: ExecutionEvent): string {
  const event = unwrapToolCall(raw);
  const detail = event.detail?.trim();
  if (!detail) return "";
  if (event.kind !== "tool") return clip(collapse(detail));

  const tool = event.label.trim().toLowerCase();
  if (detail.startsWith("{")) {
    try {
      const parsed = JSON.parse(detail);
      // 挑不出人话就宁可留空(只显示工具名),别把一串 JSON 塞进行内 —— 想看的人点开就是。
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return pickFromObject(parsed as Record<string, unknown>, tool);
    } catch {
      const picked = pickFromObject(salvageFields(detail), tool);
      if (picked) return picked;
    }
  }
  // 纯文本 detail:codex 的 exec 给命令原文、edit 给文件路径,后者缩成末两段。
  // 「像不像路径」跟 shortenPath 用同一把尺子(两种分隔符都认)—— 只认 `/` 的话,
  // server 跑在 Windows 上时 codex 报的 `C:\repo\server\src\db\index.ts` 判不成路径,
  // 一整条盘符路径原样糊在行内摘要里;同一个路径包在 JSON 的 file_path 里却是缩过的,
  // 同一份 trace 两种长相。
  const single = collapse(detail);
  const looksLikePath = /[\\/]/.test(single) && !single.includes(" ");
  return clip(looksLikePath ? shortenPath(single) : single);
}

/** 行内摘要已经把 detail 说完时,不必再让它能展开(点开只是同一句话)。 */
export function hasMoreThanSummary(event: ExecutionEvent, summary: string): boolean {
  const detail = event.detail?.trim();
  if (!detail) return false;
  return collapse(detail) !== summary;
}

/**
 * 往执行过程列表里追加一条 —— **相邻的思考过程合并成一行**。
 *
 * 思考是流式增量:执行器按小块发(codex app-server 的 reasoning delta、claude 的
 * thinking_delta),一段完整的思考因此是连着到的好几条事件。一条渲染一行的话,
 * DeepSeek 这种把完整 reasoning 正文流回来的模型就会刷出成百上千行「思考过程 The」
 * 「思考过程 output」(用户 2026-09-17 反馈)。合并只动展示:拼接不加分隔符,拼回去
 * 就是模型原文。
 *
 * 「相邻」按**渲染出来的样子**算,不按数组下标:子智能体的活动事件混在同一串里,
 * 但它们渲染在别处(isVisibleExecutionEvent 会把它们过滤掉)。不跳过的话,主会话
 * 的一段思考会被一串看不见的事件劈成几十行,治了一半等于没治。
 *
 * 返回新数组而不是就地改:调用方里既有可变的段落对象,也有 duet 那种 React state。
 */
export function appendExecutionEvent(events: ExecutionEvent[], event: ExecutionEvent): ExecutionEvent[] {
  if (event.kind === "plan") {
    const index = events.findIndex((previous) => previous.plan?.id === event.plan?.id);
    const normalized = event.plan?.delta ? { ...event, plan: { ...event.plan, text: `${events[index]?.plan?.text ?? ""}${event.plan.text}`, delta: undefined } } : event;
    return index < 0 ? [...events, normalized] : events.map((previous, at) => at === index ? normalized : previous);
  }
  if (event.kind !== "thinking") return mergeCompaction(events, event) ?? [...events, event];
  let index = events.length - 1;
  while (index >= 0 && !isVisibleExecutionEvent(events[index]!)) index -= 1;
  const previous = events[index];
  if (previous?.kind !== "thinking") return [...events, event];
  return [
    ...events.slice(0, index),
    { ...previous, detail: `${previous.detail ?? ""}${event.detail ?? ""}` },
    ...events.slice(index + 1),
  ];
}

// navi 强加给 agent 的回合结算协议。它们跟任务内容无关 —— agent 是被系统要求调的,
// 不是为了把活干完才调的。recap_only 是 Bot 说「这一轮只是复述」(mcp/src/tools/bot-memory.ts)。
const TURN_PROTOCOL = new Set(["complete_task", "pause_task", "report_stage", "ask_question", "accept_task", "recap_only"]);

// 待办清单的记账。载荷长这样:{"taskId":"1","status":"completed"} —— 只是把某一条划掉,
// 现场什么都没发生。claude 的 TaskCreate/TaskUpdate/TaskList 与 codex 的 update_plan
// 是同一件事的不同叫法。
const PLAN_BOOKKEEPING = new Set(["taskcreate", "taskupdate", "tasklist", "todowrite", "update_plan"]);

/** `mcp__navi__complete_task`(claude)/ `navi/complete_task`(codex)→ `complete_task`。 */
export function naviMcpTool(label: string): string | null {
  for (const server of NAVI_MCP_SERVER_NAMES) {
    if (label.startsWith(`mcp__${server}__`)) return label.slice(`mcp__${server}__`.length);
    if (label.startsWith(`${server}/`)) return label.slice(server.length + 1);
  }
  return null;
}

/**
 * 这一步是**记账**,不是干活。
 *
 * 用途是回合折叠的切点:切点要落在最后一次真正动手的地方,而记账调用几乎总在正文写完
 * 之后才发生(complete_task 尤其 —— 全库 22% 的回合切点是它)。拿它当切点会把整篇回答
 * 折进「过程」,外面只剩收尾那一句。
 *
 * 判据是「这一步有没有改变现场」而不是「它属不属于本项目的 MCP」:同一个 navi MCP 里的
 * dispatch / run_task / create_task_chain 是 agent 拿 navi 干活,照旧算数。
 */
export function isBookkeepingEvent(event: ExecutionEvent): boolean {
  if (event.kind !== "tool") return false;
  if (!isVisibleExecutionEvent(event)) return true;
  const navi = naviMcpTool(event.label);
  if (navi !== null) return TURN_PROTOCOL.has(navi);
  return PLAN_BOOKKEEPING.has(event.label.toLowerCase());
}
