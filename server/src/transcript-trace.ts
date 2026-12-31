// 执行过程（`<会话>.trace.jsonl`）一行长什么样、怎么验。只有类型和解析，不碰库也不碰路径：
// 工作线程（task-process/worker.ts）也从这里拿。读写那一头在 transcript.ts。
import type { AgentEvent } from "@navi/shared";
import { isTokenUsage, isUsageAccountingMark } from "@navi/shared/usage";
import { textAnchorOf, type TextAnchor } from "@navi/shared/session-output";

type AgentTraceEvent = Extract<AgentEvent, { kind: "thinking" | "tool" | "error" | "plan" }>;
type TraceTextEvent = { kind: "text"; text: string };
// 本回合的 token 用量。落 trace 而不是只落库,是因为**会话行只有累计值**——刷新
// 后要按回合把「这一轮花了多少」放回各自的气泡,就得有一份按 turnStartedAt 分组
// 的记录,而 trace 天生就是这个形状。
type TraceUsageEvent = Extract<AgentEvent, { kind: "usage" }>;
type TraceAttachmentEvent = Extract<AgentEvent, { kind: "attachment" }>;
// 本回合的执行器参数。verifyRound 记「这一回合是就地验证的第几轮」（不是验证轮时缺省），
// 读端据此把审查者的发言跟同一条会话里的实现回合分开——它俩本来长得一模一样。
type TraceRunEvent = { kind: "run"; model: string | null; reasoningEffort: string | null; verifyRound?: number | null };
export type SessionTraceEvent = AgentTraceEvent | TraceTextEvent | TraceUsageEvent | TraceAttachmentEvent | TraceRunEvent;
export type SessionTraceEntry = {
  at: string;
  turnStartedAt: string;
  /** 这条会话的第几条记录（跟 .md 共用号段，见 session-seq.ts）。老记录没有。 */
  seq?: number;
  /** 这一步落在正文的哪个位置（见 shared/src/session-output.ts 的 TextAnchor）。带号的才有。 */
  textAt?: TextAnchor | null;
  /**
   * 盘上没有、服务端**读的时候**补出来的条目才有：journal = 图片账本补回的图（agent-image-journal.ts），
   * models = 子智能体的模型档案（native-work-models.ts）。页面删消息时按盘上那份核对指纹，凭它把
   * 这几条排除在外，不必按形状和位置去猜。落盘的条目永远没有这一位。
   */
  origin?: "journal" | "models";
  event: SessionTraceEvent;
};

/**
 * 解析结果外加两位诊断。**「最后一行写了一半」和「整行写完了却解析不出来」是两回事**：
 * 前者是 agent 正在落笔的那一笔，本来就该容错（不能让它盖掉此前合法的 trace）；后者
 * 只可能是文件被写坏或从中间截断，读端必须知道，否则整份坏文件会被解释成「这条会话
 * 什么都没干」，前端的派生门禁也就永远不会触发（第 4 轮审查）。
 */
export type SessionTraceParse = {
  entries: SessionTraceEntry[];
  /** 完整的坏行数：它后面还有内容，所以不可能是写到一半。 */
  badLines: number;
  /** 末行解析不出来、且文件没有以换行收尾 —— 正在写的那一笔。 */
  truncatedTail: boolean;
};

export function parseSessionTraceLines(raw: string): SessionTraceParse {
  const entries: SessionTraceEntry[] = [];
  let badLines = 0;
  let truncatedTail = false;
  const lines = raw.split("\n");
  // 以 \n 收尾时 split 的末项是空串；否则末项就是还没写完的那一行。
  const tailIndex = raw.endsWith("\n") ? -1 : lines.length - 1;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const entry = parseTraceLine(line);
    if (entry) entries.push(entry);
    else if (index === tailIndex) truncatedTail = true;
    else badLines += 1;
  }
  return { entries, badLines, truncatedTail };
}

export function parseSessionTrace(raw: string): SessionTraceEntry[] {
  return parseSessionTraceLines(raw).entries;
}

function parseTraceLine(line: string): SessionTraceEntry | null {
  try {
    const entry = JSON.parse(line) as Partial<SessionTraceEntry>;
    if (typeof entry.at !== "string" || typeof entry.turnStartedAt !== "string") return null;
    // 号不是安全整数就当没有（照老记录读），不为它丢掉整条记录。
    if (entry.seq !== undefined && !(typeof entry.seq === "number" && Number.isSafeInteger(entry.seq) && entry.seq >= 0)) delete entry.seq;
    // 读的时候补出来的条目才带来源，盘上那一行带着它就是被写坏了（或者是谁手改的）：去掉，照盘上的算。
    if (entry.origin !== undefined) delete entry.origin;
    if (entry.textAt !== undefined) {
      const anchor = textAnchorOf(entry.textAt);
      if (anchor === undefined || entry.seq === undefined) delete entry.textAt;
      else entry.textAt = anchor;
    }
    return validTraceEvent(entry.event) ? entry as SessionTraceEntry : null;
  } catch {
    return null;
  }
}

const isString = (value: unknown): boolean => typeof value === "string";
const optionalString = (value: unknown): boolean => value === undefined || typeof value === "string";
const optionalNumber = (value: unknown): boolean => value === undefined || typeof value === "number";

/**
 * **每一种事件的负载都要验到底。** 只验 envelope（at / turnStartedAt / kind）是不够的：
 * 一行语法合法、却缺 `tool.name` 的记录会被当成有效条目放行，读端拿它去 `name.split(…)`
 * 就把整个任务页卸载成白屏——既没有 500，也没有「执行过程读取失败」的提示（第 5 轮审查）。
 * 判别联合改一次，这里就得跟着改一次；漏掉的那一支会静默变成「合法条目」。
 */
function validTraceEvent(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const e = event as Record<string, unknown>;
  switch (e.kind) {
    case "text":
    case "thinking":
      return isString(e.text);
    case "plan":
      return isString(e.id) && isString(e.text) && (e.status === "streaming" || e.status === "complete")
        && (e.delta === undefined || (e.delta === true && e.status === "streaming"));
    case "tool":
      return isString(e.name) && optionalString(e.detail)
        && (e.nativeWork === undefined || validNativeWork(e.nativeWork));
    case "attachment":
      // path 可缺省:那是「这处引用没存下副本」的明确交代(见 shared 的 attachment 事件)。
      // 但不能连 path 带 source 都没有 —— 那条记录什么都说明不了。
      return optionalString(e.path) && optionalString(e.source) && optionalNumber(e.ref)
        && optionalNumber(e.pos)
        && (e.lost === undefined || e.lost === true)
        && (e.generated === undefined || e.generated === true)
        && optionalString(e.copy)
        && (e.path !== undefined || e.source !== undefined);
    case "error":
      return isString(e.message)
        && (e.scope === undefined || e.scope === "session")
        && (e.level === undefined || e.level === "notice")
        && (e.affectsTurn === undefined || e.affectsTurn === false)
        && (e.compaction === undefined || e.compaction === "start" || e.compaction === "done" || e.compaction === "cancelled" || e.compaction === "failed");
    case "usage":
      // 口径和判据都归 shared/src/usage.ts —— 账本那边怎么定义，这里就怎么验。
      // 缺省 = 标记出现之前的旧 trace,仍然合法。
      return isTokenUsage(e.usage) && (e.accounting === undefined || isUsageAccountingMark(e.accounting));
    case "run":
      return (e.model === null || isString(e.model))
        && (e.reasoningEffort === null || isString(e.reasoningEffort))
        && (e.verifyRound === undefined || e.verifyRound === null || typeof e.verifyRound === "number");
    default:
      return false;
  }
}

/** 子智能体那一层（shared/src/native-work.ts）同样是判别联合，同样得逐支验。 */
function validNativeWork(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const work = value as Record<string, unknown>;
  if (!optionalString(work.at) || !isString(work.id)) return false;
  switch (work.type) {
    case "activity":
      return validNativeActivity(work.event);
    case "call":
      return isString(work.name) && optionalString(work.parentId)
        && !!work.input && typeof work.input === "object";
    case "result":
      return isString(work.result) && typeof work.failed === "boolean";
    case "agent":
      // status 只要求是字符串：认不出的值由 nativeWorkStatus() 归一成 "unknown"。
      return isString(work.status)
        && (work.closed === undefined || typeof work.closed === "boolean")
        && ["nativeId", "parentId", "title", "description", "message", "messageId", "result",
          "model", "requestedModel", "effort", "requestedEffort", "agentType"]
          .every((field) => optionalString(work[field]));
    default:
      return false;
  }
}

function validNativeActivity(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const activity = value as Record<string, unknown>;
  switch (activity.kind) {
    case "text":
    case "thinking":
      return isString(activity.text);
    case "tool":
      return isString(activity.name) && optionalString(activity.detail);
    case "error":
      return isString(activity.message);
    case "attachment":
      return optionalString(activity.path) && optionalString(activity.source) && optionalNumber(activity.ref)
        && optionalNumber(activity.pos) && optionalNumber(activity.rev) && optionalString(activity.version)
        && (activity.lost === undefined || activity.lost === true)
        && (activity.field === undefined || activity.field === "message" || activity.field === "result")
        && (activity.path !== undefined || activity.source !== undefined);
    default:
      return false;
  }
}
