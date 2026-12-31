// 会话正文只把新长出来的那截发出去。手机没有实时推送、每 3 秒问一次；Bot 的对话一直是同一条，
// 正文会长到好几兆，不能每问一次就整份重发。
//
// cursor = "<读到第几个字节>.<这些字节的摘要>"。摘要对得上，说明那边手里的还是这份正文的开头；
// 对不上（删过消息、文件重写过）就从头发。只算到最后一个换行：后面那半行可能还在写。
import { createHash } from "node:crypto";

const digest = (bytes: Buffer) => createHash("sha1").update(bytes).digest("base64url").slice(0, 16);

/** keep = 那边手里的留到第几个字节，后面接上 text 就是现在的整份正文。 */
export type OutputSince = { cursor: string; keep: number; text: string };

export function outputSince(output: string, have: string): OutputSince {
  const bytes = Buffer.from(output);
  const [, size, mark] = /^(\d{1,15})\.([\w-]{16})$/.exec(have) ?? [];
  const held = Number(size ?? 0);
  const keep = held > 0 && held <= bytes.length && digest(bytes.subarray(0, held)) === mark ? held : 0;
  const end = bytes.lastIndexOf(10) + 1;
  return { cursor: `${end}.${digest(bytes.subarray(0, end))}`, keep, text: bytes.subarray(keep).toString() };
}
