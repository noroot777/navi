import { readFile, stat } from "node:fs/promises";
import { and, eq, ne } from "drizzle-orm";
import { destinationFilePath, isNetworkDestination } from "@navi/shared/markdown-images";
import { markdownFileRefs, type MarkdownFileRef } from "@navi/shared/markdown-file-refs";
import { parseSessionOutput } from "@navi/shared/session-output";
import { kindOf, type ArtifactKind } from "./artifact-kind.js";
import { db } from "./db/index.js";
import { sessions } from "./db/schema.js";
import { parseSessionTraceLines, readableRunPath, sessionTracePath, sessionTranscriptPath } from "./transcript.js";

// 任务在给用户的回复里给出了哪些成品文件。只读会话正文、只认写法；文件在哪、还在不在，由
// task-artifacts.ts 去看。审查者的会话不读：那里的截图是证据，不是成品。

export type ReplyFile = {
  /** 写的是什么就是什么：绝对路径、`~/…`，或者相对工作目录。 */
  path: string;
  kind: ArtifactKind;
  /** 只在行内代码里提到，没有给链接也没有贴图。 */
  mentioned: boolean;
  /** 最后一次提到它的那一回合什么时候说完的；还没说完是 null。 */
  at: string | null;
  sessionId: string;
};

/** 能直接交给人的压缩包、表格、字幕、安装包：没有预览，但也是成品。 */
const HANDOFF_FILE = /\.(?:zip|csv|srt|vtt|epub|dmg|apk|ipa|psd|fig)$/i;

/** 仓库里大把的源码也长这样。行内代码在一句话里提到它，多半是在说改了哪个文件，不是在交成品。 */
const SOURCE_LIKE = /\.(?:html?|svg|md|markdown)$/i;

export function deliverableKind(path: string): ArtifactKind | null {
  return kindOf(path) ?? (HANDOFF_FILE.test(path) ? "file" : null);
}

/** 这一处给的是哪个本机文件；网址、带行号或锚点的引用、不是成品的类型都不算。 */
function fileOf(ref: MarkdownFileRef): Pick<ReplyFile, "path" | "kind"> | null {
  const raw = ref.target.trim();
  let path = raw;
  if (/^file:\/\//i.test(raw)) {
    try { path = decodeURIComponent(new URL(raw).pathname).replace(/^\/(?=[A-Za-z]:\/)/, ""); } catch { return null; }
  } else if (ref.kind !== "code" && /^https?:\/\/[^/]+\/api\/open-local\?/i.test(raw)) {
    path = new URL(raw).searchParams.get("path") ?? ""; // 智能体照着 navi 自己的「用本机程序打开」地址写的
  } else if (ref.kind !== "code") {
    if (isNetworkDestination(raw) || raw.includes("#")) return null;
    path = destinationFilePath(raw);
  } else if (/[\n*{}<>|]/.test(raw)) return null;
  const kind = deliverableKind(path);
  if (!kind) return null;
  if (ref.kind === "code" && !ref.apart && SOURCE_LIKE.test(path)) return null;
  return { path, kind };
}

// 面板开着时每几秒问一次，而长会话的正文有上兆字：正文没变就不重新解析，变了也只解析变了的那几段。
type Parsed = { stamp: string; segments: { text: string; at: string | null; files: Omit<ReplyFile, "at" | "sessionId">[] }[] };
const cache = new Map<string, Parsed>();
const MAX_CACHED = 64;

function remember<T>(store: Map<string, T>, key: string, value: T): T {
  store.delete(key);
  store.set(key, value);
  if (store.size > MAX_CACHED) store.delete(store.keys().next().value!);
  return value;
}

const stampOf = async (path: string) => {
  const info = await stat(path).catch(() => null);
  return info ? `${info.mtimeMs}:${info.size}` : null;
};

async function sessionFiles(taskId: string, sessionId: string): Promise<ReplyFile[]> {
  const path = readableRunPath(sessionTranscriptPath(taskId, sessionId));
  const stamp = await stampOf(path);
  if (!stamp) return [];
  let parsed = cache.get(path);
  if (parsed?.stamp !== stamp) {
    const before = new Map(parsed?.segments.map((segment) => [segment.text, segment.files]));
    const segments = parseSessionOutput(await readFile(path, "utf8")).flatMap((segment) => segment.kind !== "agent" ? [] : [{
      text: segment.text,
      at: segment.endedAt ?? null,
      files: before.get(segment.text) ?? markdownFileRefs(segment.text).flatMap((ref) => {
        const file = fileOf(ref);
        return file ? [{ ...file, mentioned: ref.kind === "code" }] : [];
      }),
    }]);
    parsed = remember(cache, path, { stamp, segments });
  }
  return parsed.segments.flatMap(({ at, files }) => files.map((file) => ({ ...file, at, sessionId })));
}

/** 按说出来的先后。同一个文件可能出现好几次，由调用方按真实路径合并。 */
export async function replyFiles(taskId: string): Promise<ReplyFile[]> {
  const rows = await db.select({ id: sessions.id }).from(sessions)
    .where(and(eq(sessions.taskId, taskId), ne(sessions.role, "reviewer"))).orderBy(sessions.startedAt);
  return (await Promise.all(rows.map(({ id }) => sessionFiles(taskId, id)))).flat();
}

const copies = new Map<string, { stamp: string; bySource: Map<string, string> }>();

/** 正文里贴过的图，说那句话时存下的副本（原文件没了还能看）。没有就是 null。 */
export async function savedCopy(taskId: string, sessionId: string, source: string): Promise<string | null> {
  const path = readableRunPath(sessionTracePath(taskId, sessionId));
  const stamp = await stampOf(path);
  if (!stamp) return null;
  let known = copies.get(path);
  if (known?.stamp !== stamp) {
    const lines = (await readFile(path, "utf8")).split("\n").filter((line) => line.includes('"attachment"') && line.includes('"source"'));
    const bySource = new Map<string, string>();
    for (const { event } of parseSessionTraceLines(lines.join("\n")).entries) {
      if (event.kind === "attachment" && event.source && event.path) bySource.set(destinationFilePath(event.source), event.path);
    }
    known = remember(copies, path, { stamp, bySource });
  }
  return known.bySource.get(source) ?? null;
}
