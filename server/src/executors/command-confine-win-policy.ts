// Windows 那层沙箱的范围（command-confine-win.ts 交给系统的那份策略）：读得到哪些、拒读哪些，编成系统认的字节。
//
// 跟 macOS 那份反过来：容器默认什么都读不到，只有 Windows 和 Program Files 这类系统目录本来就放给所有应用容器。所以别的盘
// 不用点名拒，装在系统目录以外的工具反而要点名放（toolDirs）。
//
// 几处容易想当然的，都是在 Windows 11 26300 上试出来的：
//  · 越具体的路径越算数，跟先后无关；放行和拒绝写了同一个路径按拒绝算，所以先把相同的去掉。
//  · 按路径管，不按文件管：跑到一半新建、删了重建、改名搬进来的，都照这份范围算。
//  · 没写进名单的目录归它自己的权限管：没有专门放给应用容器的，里面现有的、以后新建的（权限跟着它走）都读不到，只看得见
//    通往开口的那几级目录的属性。放给了的（Program Files 那样）就全读得到，非得明着拒不可。
//  · 明着拒了的目录，权限又没放给应用容器的，连属性都看不了：node 解析脚本的真实路径、PowerShell 进目录时走到它就停了。
//    所以开口外面的每一层看它自己的权限定，两种写法正好互补（around）。
//  · 拒绝项的上一级都不存在（盘没插、目录还没建）时，整份策略建不起来，还会留下一个空的容器目录（deniable）。
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { splitPathList } from "../platform.js";
import { realPath, within } from "./agy-scope-gate.js";
import { isDir } from "./spawn.js";
import { readScope, type WriteConfinement } from "./write-confine.js";

/** 所有人的用户目录。只补在这一份里：Bot 自己那一轮的名单会交给执行器的沙箱，有的是拿改目录权限来实现的，不该动到这一层。 */
const USERS = `${process.env.SystemDrive ?? "C:"}\\Users`;

const ICACLS = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");

export type WindowsScope = { readable: string[]; denied: string[] };

/** readScope 把盘根写成了 `D:`，那在 Windows 上是「D 盘的当前目录」。 */
const real = (path: string) => realPath(/^[a-z]:$/i.test(path) ? `${path}\\` : path);
/** 不分大小写地去重：Windows 上是同一个目录。 */
const distinct = (paths: string[]) => [...new Map(paths.map((path) => [path.toLowerCase(), path])).values()];

/** 写得进策略的拒绝项：上一级不存在就往上收到第一级不存在的那层；盘不在、网络路径（容器不通网络）就不用写。 */
function deniable(path: string): string | null {
  if (path.startsWith("\\\\")) return null;
  const parent = dirname(path);
  if (parent === path) return existsSync(path) ? path : null;
  return existsSync(parent) ? path : deniable(parent);
}

/** 权限里有没有一条是放给「所有应用容器」（含受限的那种）的。没有权限表等于放给所有人。 */
const shared = (sddl: string | undefined) => !sddl || !/D:/.test(sddl) || /NO_ACCESS_CONTROL/.test(sddl)
  || /\([XOZ]?A;[^()]*;(AC|S-1-15-2-1|S-1-15-2-2)[;)]/i.test(sddl);

/**
 * 一批目录、文件的权限（名字小写 → SDDL）。icacls 导出的是「一行名字、一行权限」，跟系统语言无关；读不出的那几个不在里面。
 * 带上 `\\?\` 才读得到名叫 `nul` 的文件（在 Git Bash 里写 `>nul` 就会落下一个），它又没法点名拒。
 */
function permissions(target: string): Map<string, string> {
  const stage = mkdtempSync(join(tmpdir(), "navi-confine-"));
  try {
    const saved = join(stage, "acl");
    spawnSync(ICACLS, [`\\\\?\\${target}`, "/save", saved, "/c", "/q"], { stdio: "ignore", timeout: 20_000, windowsHide: true });
    const lines = existsSync(saved) ? readFileSync(saved, "utf16le").replace(/^\ufeff/, "").split(/\r?\n/) : [];
    return new Map(lines.flatMap((line, index) => index % 2 ? [[lines[index - 1]!.toLowerCase(), line] as const] : []));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * 拒读区里开了口子：开口外面的每一层，权限放给了应用容器的（或者读不出来的）明着拒，把现在和以后的都盖住；没放给的不写，
 * 它本来就读不到 —— 里面现有的目录、单独放给了应用容器的文件照样逐个点名拒。落在别的开口里的那种，外面那层放行会一直管下来，
 * 只能明着拒。目录联接不用列，顺着它走到的地方按那边的真实路径算。
 *
 * 管不到的只剩一种：命令跑起来之后，有人在这几层里新放了一个东西、又专门把它放给所有应用容器。
 */
function around(path: string, opens: string[], done: Set<string>, known?: Map<string, string>): string[] {
  if (opens.some((open) => within(open, path)) || !opens.some((open) => within(path, open))) return [path];
  if (done.has(path.toLowerCase())) return []; // 拒读项互相套着，外面那项已经带出来了
  done.add(path.toLowerCase());
  if (shared((known ?? permissions(path)).get(basename(path).toLowerCase()))) return [path];
  try {
    const entries = readdirSync(path, { withFileTypes: true });
    const inside = permissions(join(path, "*"));
    return entries.flatMap((entry) => {
      const child = join(path, entry.name);
      if (opens.some((open) => within(open, child))) return [];
      if (entry.isDirectory()) return around(child, opens, done, inside);
      return entry.isFile() && shared(inside.get(entry.name.toLowerCase())) ? [child] : [];
    });
  } catch {
    return [path];
  }
}

/**
 * PATH 上、又不在拒读区里的工具目录。`bin` 这类子目录连上一级一起放（工具的库在旁边），除非上一级里有 Navi 认得的东西 ——
 * 那多半是放项目的地方。装在用户目录里的照样读不到，跟 macOS 一样；只有 Navi 自己用的 node 例外，Windows 上没有别的趁手的脚本工具。
 */
function toolDirs(pathList: string, known: string[], denied: string[]): string[] {
  const dirs = splitPathList(pathList).filter((entry) => /^[a-z]:[\\/]/i.test(entry) && isDir(entry)).map(real)
    .filter((dir) => dirname(dir) !== dir && !denied.some((root) => within(root, dir)));
  const homes = dirs.filter((dir) => /^(bin|cmd|scripts)$/i.test(basename(dir))).map((dir) => dirname(dir))
    .filter((dir) => dirname(dir) !== dir && !known.some((path) => within(dir, path)));
  return [...dirs, ...homes, real(dirname(process.execPath))];
}

export function windowsScope(confine: WriteConfinement, pathList: string): WindowsScope {
  const scope = readScope(confine);
  const opens = distinct([scope.root, ...scope.dirs, ...scope.files].map(real).filter((path) => isAbsolute(path)));
  const open = new Set(opens.map((path) => path.toLowerCase()));
  const denied = distinct([USERS, ...scope.denied].map(real).map(deniable).filter((path): path is string => !!path))
    .filter((path) => !open.has(path.toLowerCase()));
  const refused = new Set(denied.map((path) => path.toLowerCase()));
  const tools = toolDirs(pathList, [...opens, ...denied], denied).filter((path) => !refused.has(path.toLowerCase()));
  const readable = distinct([...opens, ...tools]);
  const done = new Set<string>();
  return { readable, denied: distinct(denied.flatMap((path) => around(path, readable, done))) };
}

/**
 * 剪贴板、别的窗口、系统设置、注销一概不许（`JOB_OBJECT_UILIMIT_*` 的低八位）。输入法和模拟输入那两位旧一点的版本不认；
 * 截屏这几位管不到，靠单独的窗口站挡（command-confine-win.ts）。
 */
const UI_LIMITS = 0xff;

/** 一段数据：写在哪、多长、怎么填。 */
type Field = { slot: number; size: 1 | 4 | 8; write: (at: number) => void };

/**
 * 系统要的是一份 FlatBuffer（标识 `PSEC`，字段编号见 microsoft/mxc 的 process_security_environment）。只用得到其中几个
 * 字段，自己编：官方的包有一百多兆，还会上报使用数据。网络一栏写「默认拒绝、没有例外」，也不给任何网络能力。
 */
export function securityPolicy({ readable, denied }: WindowsScope): Buffer {
  let data = Buffer.alloc(8);
  data.write("PSEC", 4, "latin1");
  const append = (bytes: Buffer, align: number): number => {
    const at = Math.ceil(data.length / align) * align;
    data = Buffer.concat([data, Buffer.alloc(at - data.length), bytes]);
    return at;
  };
  /** 引用一律往后指：先占位，写完被引用的再回填。 */
  const pointTo = (make: () => number) => (at: number) => { const target = make(); data.writeUInt32LE(target - at, at); };
  const text = (value: string) => () => {
    const bytes = Buffer.from(value, "utf8");
    const out = Buffer.alloc(4 + bytes.length + 1);
    out.writeUInt32LE(bytes.length);
    bytes.copy(out, 4);
    return append(out, 4);
  };
  const list = (values: string[]) => () => {
    const out = Buffer.alloc(4 + 4 * values.length);
    out.writeUInt32LE(values.length);
    const at = append(out, 4);
    values.forEach((value, index) => pointTo(text(value))(at + 4 + 4 * index));
    return at;
  };
  const table = (fields: Field[]) => () => {
    const index = Buffer.alloc(4 + 2 * (Math.max(...fields.map((field) => field.slot)) + 1));
    let size = 4;
    const placed = fields.map((field) => {
      const offset = Math.ceil(size / field.size) * field.size;
      size = offset + field.size;
      index.writeUInt16LE(offset, 4 + 2 * field.slot);
      return { ...field, offset };
    });
    index.writeUInt16LE(index.length, 0);
    index.writeUInt16LE(size, 2);
    const indexAt = append(index, 2);
    const at = append(Buffer.alloc(size), 8);
    data.writeInt32LE(at - indexAt, at);
    for (const field of placed) field.write(at + field.offset);
    return at;
  };
  const ref = (slot: number, make: () => number): Field => ({ slot, size: 4, write: pointTo(make) });
  const denyAll = table([{ slot: 0, size: 1, write: (at) => { data.writeInt8(0, at); } }]);
  pointTo(table([
    { slot: 0, size: 4, write: (at) => { data.writeUInt16LE(1, at); } }, // 版本 1.0：主、次各两字节
    { slot: 3, size: 8, write: (at) => { data.writeBigUInt64LE(BigInt(UI_LIMITS), at); } },
    ref(5, list(readable)),
    ...(denied.length ? [ref(6, list(denied))] : []),
    ref(7, table([ref(1, denyAll)])),
  ]))(0);
  return data;
}
