// 前端产物包用的最小 tar（ustar + pax 长路径），只读写普通文件。
//
// 不调系统的 `tar`：产物包要在 Linux 的 Hub 上解、在 mac 和 Windows 的本机上打（本机设置里的上传和导出，
// docs/hub.md 5.5），各平台的 tar 行为和有没有都不一样（mac 的 bsdtar 会夹带 `._` 文件和扩展属性）。更要紧
// 的是**解包前先在内存里逐项核对**：链接、设备、越界路径一律拒，核对完才落盘 —— 系统 tar 解到哪算哪。
import { gunzipSync, gzipSync } from "node:zlib";

const BLOCK = 512;
/** 解压后的上限：挡住压缩炸弹。前端产物几十 MB，这个数留足了余量。 */
const MAX_UNPACKED = 512 * 1024 * 1024;

export type TarEntry = { path: string; data: Buffer };

export class TarError extends Error {}

function writeString(header: Buffer, text: string, offset: number, length: number): void {
  Buffer.from(text, "utf8").copy(header, offset, 0, length);
}

function writeOctal(header: Buffer, value: number, offset: number, length: number): void {
  writeString(header, value.toString(8).padStart(length - 1, "0"), offset, length - 1);
}

function headerBlock(name: string, size: number, type: string, prefix = ""): Buffer {
  const header = Buffer.alloc(BLOCK);
  writeString(header, name, 0, 100);
  writeOctal(header, 0o644, 100, 8);
  writeOctal(header, 0, 108, 8);
  writeOctal(header, 0, 116, 8);
  writeOctal(header, size, 124, 12);
  writeOctal(header, 0, 136, 12);
  header.fill(" ", 148, 156);
  writeString(header, type, 156, 1);
  writeString(header, "ustar\u000000", 257, 8);
  writeString(header, prefix, 345, 155);
  let sum = 0;
  for (const byte of header) sum += byte;
  writeString(header, `${sum.toString(8).padStart(6, "0")}\u0000 `, 148, 8);
  return header;
}

const pad = (size: number): Buffer => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/** 路径装得进 ustar 的 name（100）+ prefix（155）就用它们，装不下就前面垫一条 pax 记录。 */
function entryHeaders(path: string, size: number): Buffer[] {
  if (Buffer.byteLength(path) <= 100) return [headerBlock(path, size, "0")];
  const cut = path.lastIndexOf("/", 155);
  if (cut > 0 && Buffer.byteLength(path.slice(0, cut)) <= 155 && Buffer.byteLength(path.slice(cut + 1)) <= 100) {
    return [headerBlock(path.slice(cut + 1), size, "0", path.slice(0, cut))];
  }
  const body = `path=${path}\n`;
  let length = Buffer.byteLength(body) + 2;
  while (Buffer.byteLength(`${length} ${body}`) !== length) length = Buffer.byteLength(`${length} ${body}`);
  const record = Buffer.from(`${length} ${body}`, "utf8");
  return [headerBlock("././@PaxHeader", record.length, "x"), record, pad(record.length), headerBlock(path.slice(-100), size, "0")];
}

export function packTarGz(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    parts.push(...entryHeaders(entry.path, entry.data.length), entry.data, pad(entry.data.length));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return gzipSync(Buffer.concat(parts));
}

const readString = (block: Buffer, offset: number, length: number): string => {
  const raw = block.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? raw.length : end).toString("utf8");
};

function readOctal(block: Buffer, offset: number, length: number): number {
  if (block[offset]! & 0x80) throw new TarError("包里有超大成员（base-256 长度），不收");
  const text = readString(block, offset, length).trim();
  if (!/^[0-7]*$/.test(text)) throw new TarError("tar 头里的数字不是八进制");
  return text ? parseInt(text, 8) : 0;
}

function checksumOk(block: Buffer): boolean {
  const stored = readOctal(block, 148, 8);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : block[i]!;
  return sum === stored;
}

function paxPath(record: Buffer): string | null {
  let path: string | null = null;
  let at = 0;
  while (at < record.length) {
    const space = record.indexOf(0x20, at);
    if (space < 0) break;
    const length = Number(record.subarray(at, space).toString("ascii"));
    if (!Number.isInteger(length) || length <= 0) break;
    const kv = record.subarray(space + 1, at + length - 1).toString("utf8");
    if (kv.startsWith("path=")) path = kv.slice(5);
    at += length;
  }
  return path;
}

/** 解开 tar.gz，只回普通文件。目录条目跳过；链接、设备、FIFO 之类一律拒。路径只去掉打包时的 `./` 前缀，核对交给调用方。 */
export function unpackTarGz(gz: Buffer): TarEntry[] {
  let tar: Buffer;
  try {
    tar = gunzipSync(gz, { maxOutputLength: MAX_UNPACKED });
  } catch (error) {
    throw new TarError(`解压失败（不是 tar.gz，或者解开后超过 ${MAX_UNPACKED / 1024 / 1024}MB）：${(error as Error).message}`);
  }
  const out: TarEntry[] = [];
  let offset = 0;
  let longName: string | null = null;
  while (offset + BLOCK <= tar.length) {
    const block = tar.subarray(offset, offset + BLOCK);
    if (block.every((byte) => byte === 0)) break;
    if (!checksumOk(block)) throw new TarError("tar 头校验和不对：包坏了");
    const size = readOctal(block, 124, 12);
    const type = String.fromCharCode(block[156]!);
    const data = tar.subarray(offset + BLOCK, offset + BLOCK + size);
    if (data.length !== size) throw new TarError("包被截断了");
    offset += BLOCK + size + ((BLOCK - (size % BLOCK)) % BLOCK);
    if (type === "x") { longName = paxPath(data) ?? longName; continue; }
    if (type === "L") { longName = readString(data, 0, data.length); continue; }
    if (type === "g") continue;
    const prefix = readString(block, 345, 155);
    const name = longName ?? (prefix ? `${prefix}/${readString(block, 0, 100)}` : readString(block, 0, 100));
    longName = null;
    if (type === "5") continue;
    if (type !== "0" && type !== "\u0000" && type !== "7") throw new TarError(`包里有不收的成员（类型 ${JSON.stringify(type)}，比如链接）：${name}`);
    out.push({ path: name.replace(/^(?:\.\/)+/, ""), data: Buffer.from(data) });
  }
  return out;
}
