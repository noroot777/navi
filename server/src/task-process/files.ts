// 会话的正文和执行过程，读过一次就留着：手机每几秒问一次，执行过程能有几 MB，跑着的时候每次只读新写进去的那一截。
import { open, readFile, stat } from "node:fs/promises";
import { parseSessionTraceLines, readableRunPath, sessionTracePath, sessionTranscriptPath, type SessionTraceEntry } from "../transcript.js";

type Shape = { ino: number; size: number; mtimeMs: number };
type Text = Shape & { value: string };
/** `end` = 读到第几个字节（停在整行上），`torn` = 后面还有半行；`mark` = `end` 之前的几个字节，文件被就地改写过就对不上。 */
type Trace = Shape & { end: number; mark: Buffer; entries: SessionTraceEntry[]; bad: boolean; torn: boolean };

/** 正文读不出来，或者执行过程坏了的，都是 null。 */
export type SessionFiles = { output: string | null; trace: SessionTraceEntry[] | null };

const MARK = 64;
/** 留在手上的执行过程总共多大（按文件算），和多久没人问就放掉。 */
const HELD_BYTES = 48 * 1024 * 1024;
const IDLE_MS = 2 * 60_000;

const texts = new Map<string, Text>();
const traces = new Map<string, Trace>();
let sweep: NodeJS.Timeout | null = null;

function same(held: Shape | undefined, now: Shape): boolean {
  return !!held && held.ino === now.ino && held.size === now.size && held.mtimeMs === now.mtimeMs;
}

/** 文件不在是 null，别的读失败照抛。 */
async function shapeOf(path: string): Promise<Shape | null> {
  try {
    const { ino, size, mtimeMs } = await stat(path);
    return { ino, size, mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** 用过的挪到末尾，超了从头上丢；手上这一份再大也留着。 */
function keep<T extends Shape>(held: Map<string, T>, path: string, value: T): T {
  held.delete(path);
  held.set(path, value);
  let total = [...held.values()].reduce((sum, one) => sum + one.size, 0);
  for (const [old, one] of held) {
    if (total <= HELD_BYTES || old === path) break;
    held.delete(old);
    total -= one.size;
  }
  if (sweep) clearTimeout(sweep);
  sweep = setTimeout(() => { texts.clear(); traces.clear(); }, IDLE_MS);
  sweep.unref();
  return value;
}

async function readText(path: string): Promise<Text | null> {
  const shape = await shapeOf(path);
  if (!shape) return null;
  const held = texts.get(path);
  return keep(texts, path, held && same(held, shape) ? held : { ...shape, value: await readFile(path, "utf8") });
}

async function readTrace(path: string): Promise<Trace | null> {
  const shape = await shapeOf(path);
  if (!shape) return null;
  const held = traces.get(path);
  if (held && same(held, shape)) return keep(traces, path, held);
  const file = await open(path, "r");
  try {
    const readAt = async (from: number, length: number) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, from);
      return buffer.subarray(0, bytesRead);
    };
    const grown = !!held && !held.bad && held.ino === shape.ino && shape.size >= held.end
      && (await readAt(held.end - held.mark.length, held.mark.length)).equals(held.mark);
    const from = grown ? held.end : 0;
    const bytes = await readAt(from, shape.size - from);
    // 末尾没写完的那半行留给下一次。
    const whole = bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1);
    const parsed = parseSessionTraceLines(whole.toString("utf8"));
    const end = from + whole.length;
    return keep(traces, path, {
      ...shape, end,
      mark: whole.length ? Buffer.from(whole.subarray(Math.max(0, whole.length - MARK))) : grown ? held.mark : Buffer.alloc(0),
      entries: !grown ? parsed.entries : parsed.entries.length ? held.entries.concat(parsed.entries) : held.entries,
      bad: parsed.badLines > 0,
      torn: bytes.length > whole.length,
    });
  } finally {
    await file.close();
  }
}

/** 两份文件此刻的样子：没变就不用读。 */
export async function sessionFilesStamp(taskId: string, sessionId: string): Promise<string> {
  const shapes = await Promise.all([sessionTranscriptPath, sessionTracePath].map((path) => shapeOf(readableRunPath(path(taskId, sessionId))).catch(() => null)));
  return shapes.map((shape) => shape ? `${shape.ino}:${shape.size}:${shape.mtimeMs}` : "-").join("/");
}

/** `closed` = 这条会话收了尾：末尾还残着半行就是写断了，跟坏行一样不能信（同 GET /sessions/:id/trace）。 */
export async function sessionFiles(taskId: string, sessionId: string, closed: boolean): Promise<SessionFiles> {
  const output = await readText(readableRunPath(sessionTranscriptPath(taskId, sessionId))).catch(() => null);
  const trace = await readTrace(readableRunPath(sessionTracePath(taskId, sessionId))).catch(() => "broken" as const);
  const broken = trace === "broken" || (!!trace && (trace.bad || (closed && trace.torn)));
  return { output: output?.value ?? null, trace: broken ? null : trace?.entries ?? [] };
}
