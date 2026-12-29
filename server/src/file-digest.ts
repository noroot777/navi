import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";

// 成品交上来那一刻的内容指纹：回头看「后来有没有改过」时，修改时间会被检出、复制带歪，内容不会
// （task-deliverables.ts）。几百兆的成片不算，那种只看大小和修改时间。

const MAX_DIGEST_BYTES = 32 * 1024 * 1024;

/** 磁盘上一个文件现在的指纹。读不了、不是文件、太大都是 null。 */
export async function fileDigest(path: string): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_DIGEST_BYTES) return null;
    return createHash("sha256").update(await readFile(path)).digest("hex");
  } catch {
    return null;
  }
}
