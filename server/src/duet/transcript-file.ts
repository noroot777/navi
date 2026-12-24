// 讨论记录 `transcript.jsonl` 怎么写、怎么读：一行一条 JSON，写和读只认这一份口径。
//
// 磁盘满、进程被杀都可能让一行只落下一半。「写进去了」因此只有一个意思 —— 盘上有**完整解析得出来**的那一行；字节里出现过
// 它的编号不算。半截的那一行读的时候跳过，写的时候隔开：下一条另起一行，不接在它后面跟着一起坏掉。
import { appendFileSync, closeSync, fstatSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNS_DIR } from "../paths.js";

export const transcriptPath = (taskId: string): string => join(RUNS_DIR, taskId, "transcript.jsonl");

/** 上一次写到一半，最后一行还没收口。 */
function torn(path: string): boolean {
  let fd: number;
  try { fd = openSync(path, "r"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  try {
    const { size } = fstatSync(fd);
    const last = Buffer.alloc(1);
    return size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  } finally { closeSync(fd); }
}

/** 追加一条。写不成往外抛，算不算数由调用方定。 */
export function appendRow(taskId: string, row: unknown): void {
  const path = transcriptPath(taskId);
  appendFileSync(path, `${torn(path) ? "\n" : ""}${JSON.stringify(row)}\n`);
}

/** 逐行解析，坏行跳过。没有这份文件 = 还没有记录；别的读错往外抛，不当成「没有」。 */
export function readRows(taskId: string): any[] {
  let raw: string;
  try { raw = readFileSync(transcriptPath(taskId), "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return raw.split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
}

/** 整份换掉：先写旁边再改名，写到一半不会把原来那份毁了。 */
export function rewriteRows(taskId: string, rows: readonly unknown[]): void {
  const path = transcriptPath(taskId);
  writeFileSync(`${path}.tmp`, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  renameSync(`${path}.tmp`, path);
}
