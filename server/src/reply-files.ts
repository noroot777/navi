import { readFile, stat } from "node:fs/promises";
import { and, eq, notInArray } from "drizzle-orm";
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
  /** 用行内代码写的，没有给链接也没有贴图。 */
  mentioned: boolean;
  /** 只是一句话里提到，不算给。 */
  aside?: true;
  /** 最后一次提到它的那一回合什么时候说完的；还没说完是 null。 */
  at: string | null;
  /** 那一回合什么时候开始的；老记录没有。 */
  turn?: string | null;
  sessionId: string;
};

/** 能直接交给人的压缩包、表格、字幕、安装包：没有预览，但也是成品。 */
export const HANDOFF_FILE = /\.(?:zip|csv|srt|vtt|epub|dmg|apk|ipa|psd|fig)$/i;

/**
 * 源码、工程配置、日志。给了链接的文件都算交出来，唯独这些不算：回复里链到它们是在指给人看改了哪儿、
 * 依据在哪儿（线上的回复里，链到源码的比链到成品的多）。日志目录里的一样。
 */
const REFERENCE_FILE = new RegExp([
  "[/\\\\]logs?[/\\\\]",
  "(?:^|[/\\\\])(?:\\.[^/\\\\]*|(?:docker|make|gem|rake|proc)file[^/\\\\]*|(?:package|package-lock|composer|jsconfig|tsconfig[^/\\\\]*)\\.json)$",
  "\\.(?:[cm]?[jt]sx?|vue|svelte|astro|css|s[ac]ss|less|py|ipynb|rb|php|go|rs|swift|m|mm|java|kts?|scala|cs|c|cc|cpp|h|hpp|lua|pl|r|dart|ex|exs|zig|sql|graphql|proto|sh|bash|zsh|fish|ps1|bat|cmd|ya?ml|toml|ini|cfg|conf|properties|plist|lock|mod|sum|gradle|cmake|tf|log|diff|patch)$",
].join("|"), "i");

/** 这一处写的是本机哪个位置；网址、不像路径的是 null。 */
export function writtenPath(ref: MarkdownFileRef): string | null {
  const raw = ref.target.trim();
  if (/^file:\/\//i.test(raw)) {
    try { return decodeURIComponent(new URL(raw).pathname).replace(/^\/(?=[A-Za-z]:\/)/, ""); } catch { return null; }
  }
  if (ref.kind === "code") return /[\n*{}<>|]/.test(raw) ? null : raw;
  // 智能体照着 navi 自己的「用本机程序打开」地址写的
  if (/^https?:\/\/[^/]+\/api\/open-local\?/i.test(raw)) return new URL(raw).searchParams.get("path");
  return isNetworkDestination(raw) ? null : destinationFilePath(raw);
}

/** 这一处给的是哪个本机文件；网址、带行号或锚点的引用、不是成品的类型都不算。 */
function fileOf(ref: MarkdownFileRef): Pick<ReplyFile, "path" | "kind"> | null {
  const path = writtenPath(ref);
  if (!path || (ref.kind !== "code" && !/^(?:file|https?):/i.test(ref.target.trim()) && ref.target.includes("#"))) return null;
  const known = kindOf(path) ?? (HANDOFF_FILE.test(path) ? "file" : null);
  if (known || ref.kind === "code") return known && { path, kind: known };
  return /\.[A-Za-z][A-Za-z0-9]*$/.test(path) && !REFERENCE_FILE.test(path) ? { path, kind: "file" } : null;
}

// 面板开着时每几秒问一次，而长会话的正文有上兆字：正文没变就不重新解析，变了也只解析变了的那几段。
type Parsed = { stamp: string; segments: { text: string; at: string | null; turn?: string | null; files: Omit<ReplyFile, "at" | "turn" | "sessionId">[] }[] };
const cache = new Map<string, Parsed>();
const MAX_CACHED = 64;

function remember<T>(store: Map<string, T>, key: string, value: T): T {
  store.delete(key);
  store.set(key, value);
  if (store.size > MAX_CACHED) store.delete(store.keys().next().value!);
  return value;
}

/** 没有这份记录是 null；读不了就抛：分不清是没说过还是没读到，不能当成没有。 */
const stampOf = (path: string) => stat(path).then((info) => `${info.mtimeMs}:${info.size}`, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return null;
  throw error;
});

async function sessionFiles(taskId: string, sessionId: string): Promise<ReplyFile[]> {
  const path = readableRunPath(sessionTranscriptPath(taskId, sessionId));
  const stamp = await stampOf(path);
  if (!stamp) return [];
  let parsed = cache.get(path);
  if (parsed?.stamp !== stamp) {
    const before = new Map(parsed?.segments.map((segment) => [segment.text, segment.files]));
    const text = await readFile(path, "utf8");
    const segments = parseSessionOutput(text).flatMap((segment) => segment.kind !== "agent" ? [] : [{
      text: segment.text,
      at: segment.endedAt ?? null,
      turn: segment.turnStartedAt,
      files: before.get(segment.text) ?? markdownFileRefs(segment.text).flatMap((ref) => {
        const file = fileOf(ref);
        return file ? [{ ...file, mentioned: ref.kind === "code", ...(ref.aside ? { aside: ref.aside } : {}) }] : [];
      }),
    }]);
    parsed = remember(cache, path, { stamp, segments });
  }
  return parsed.segments.flatMap(({ at, turn, files }) => files.map((file) => ({ ...file, at, turn, sessionId })));
}

/** 在旁边看的：审查者和顾问说的是对活的意见，不是在交活。 */
export const BYSTANDERS = ["reviewer", "advisor"];

const replySessions = async (taskId: string) => (await db.select({ id: sessions.id }).from(sessions)
  .where(and(eq(sessions.taskId, taskId), notInArray(sessions.role, BYSTANDERS))).orderBy(sessions.startedAt)).map((row) => row.id);

type OnUnread = (reason: unknown) => void;

/** 逐条会话读。读不了的那几条交给 `onUnread`，不连累清单和别的会话。 */
const eachSession = async <T>(taskId: string, onUnread: OnUnread, read: (sessionId: string) => Promise<T[]>): Promise<T[]> =>
  (await Promise.all((await replySessions(taskId)).map((id) => read(id).catch((reason: unknown) => {
    onUnread(reason);
    return [];
  })))).flat();

/** 按说出来的先后。同一个文件可能出现好几次，由调用方按真实路径合并。 */
export const replyFiles = (taskId: string, onUnread: OnUnread): Promise<ReplyFile[]> =>
  eachSession(taskId, onUnread, (id) => sessionFiles(taskId, id));

/** navi 存下的副本在 uploads 里叫什么；数据目录搬过家，老记录写的是搬家前的位置，按名字认。不是副本给 null。 */
const copyNameOf = (path: string) => /[/\\]uploads[/\\]([\w-]{12}-[^/\\]+)$/.exec(path)?.[1] ?? null;

/** codex 自己存生成的图的地方。只有老记录靠它认：那时事件上还没有 `generated`。 */
const CODEX_DRAWING = /[/\\]generated_images[/\\]/;

/** `copy` 是附件名，`original` 是生图那一头自己存的文件。 */
export type GeneratedImage = { copy?: string; original?: string; turn: string; at: string };
type Images = { stamp: string; bySource: Map<string, string>; generated: GeneratedImage[] };
const images = new Map<string, Images>();

/** 一条会话的执行过程里跟成品有关的两样：正文贴图时存下的副本，和模型直接生成的图。 */
async function sessionImages(taskId: string, sessionId: string): Promise<Images | null> {
  const path = readableRunPath(sessionTracePath(taskId, sessionId));
  const stamp = await stampOf(path);
  if (!stamp) return null;
  const known = images.get(path);
  if (known?.stamp === stamp) return known;
  const text = await readFile(path, "utf8");
  const bySource = new Map<string, string>();
  const generated: GeneratedImage[] = [];
  const lines = text.split("\n");
  // 紧挨在上一行的那个副本：老记录靠它给原件配对。
  let above: { line: number; copy: string } | null = null;
  for (const [line, raw] of lines.entries()) {
    if (!raw.includes('"attachment"')) continue;
    const { event, turnStartedAt: turn, at } = parseSessionTraceLines(raw).entries[0] ?? {};
    if (event?.kind !== "attachment" || !event.path) continue;
    const copy = copyNameOf(event.path);
    if (event.source) { if (copy) bySource.set(destinationFilePath(event.source), copy); continue; }
    if (event.computer) continue;
    if (copy) {
      if (event.generated) generated.push({ copy, turn: turn!, at: at! });
      above = { line, copy };
    } else if (event.generated || CODEX_DRAWING.test(event.path)) {
      // 没有标记的老记录，原件和它的副本是同一下写进去的，中间不会隔着别的。
      const twin = event.generated ? event.copy && copyNameOf(event.copy) : above?.line === line - 1 ? above.copy : null;
      const known = twin ? generated.findIndex((image) => image.copy === twin && !image.original) : -1;
      generated.splice(known < 0 ? generated.length : known, known < 0 ? 0 : 1, { ...(twin ? { copy: twin } : {}), original: event.path, turn: turn!, at: at! });
    }
  }
  return remember(images, path, { stamp, bySource, generated });
}

/** 正文里贴过的图，说那句话时存下的副本（附件名；原文件没了还能看）。先找这一处所在的会话，再找更早的。 */
export async function savedCopy(taskId: string, sessionId: string, source: string): Promise<string | null> {
  for (const id of [sessionId, ...(await replySessions(taskId)).reverse()]) {
    const copy = (await sessionImages(taskId, id))?.bySource.get(source);
    if (copy) return copy;
  }
  return null;
}

/** 模型直接生成、当场摊在会话里给用户看的图。 */
export const generatedImages = (taskId: string, onUnread: OnUnread): Promise<GeneratedImage[]> =>
  eachSession(taskId, onUnread, async (id) => (await sessionImages(taskId, id))?.generated ?? []);
