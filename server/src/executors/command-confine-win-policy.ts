// Windows 那层沙箱的范围（command-confine-win.ts 交给系统的那份策略）：读得到哪些、拒读哪些，编成系统认的字节。
//
// 跟 macOS 那份反过来：容器默认什么都读不到，只有 Windows 和 Program Files 这类系统目录本来就放给所有应用容器。所以别的盘
// 不用点名拒，装在系统目录以外的工具反而要点名放（toolDirs）。
//
// 拒读区一律整片明着拒，开口写在里面：不看目录现在的权限，也不列里面有什么。「没写进名单的本来就读不到」靠不住 —— 单独放给了
// 所有应用容器的（Program Files 那样，或者用户自己放的）就读得到，而且谁都能在命令跑到一半时再放。写不进名单的就不许挂
// （deniable）。代价只落在拒读区里面的开口上（用户目录里的项目、Bot 的家目录）：外面那几级目录连属性都看不了，PowerShell 进不去
// （完整路径照样用），node 要带 `--preserve-symlinks` 和 `--preserve-symlinks-main` 才跑得了脚本。告诉 Bot 的在 bot/context-view.ts。
//
// 几处容易想当然的，都是在 Windows 11 26300 上试出来的：
//  · 越具体的路径越算数，跟先后无关；放行和拒绝写了同一个路径按拒绝算，所以先把相同的去掉。
//  · 按路径管，不按文件管：跑到一半新建、删了重建、改名搬进来的、改了权限的，都照这份范围算。
//  · 拒绝项的上一级都不存在（目录还没建）时，整份策略建不起来，往上收到存在的那层；盘没接上就没得收了。
//  · **网络路径一律不进名单**，映射成盘符的也算。别的主机上的，写不写都是「Network access is denied」；主机连不上时，写进
//    开口要等 21 秒，写进拒绝项整份建不起来。这台电脑自己开的共享写进开口倒是读得到，可是套在里面的隐藏目录按本机写法拒
//    不住，所以也不写，让用户改用本机路径登记。
//
// 路径可能在网络上，这里又在 Navi 的主线程里，所以**一次都不碰盘**：要问的列在 commandAsks，由 disk-survey.ts 先问好，这里只照
// 答案算。没答上来的开口、工具目录不放行；没答上来的隐藏目录是盘符开头的，说不清以后读不读得到，就不许挂。写成网络路径的
// 隐藏目录没答上来，容器自己碰不到它；它万一是本机某处的另一个名字，那一头已经把所有项目都关上了（DiskSurvey.shut）。
import { win32 } from "node:path";
import type { DiskSurvey } from "./disk-survey.js";
import { norm, readScope, type WriteConfinement } from "./write-confine.js";

/** 所有人的用户目录。只补在这一份里：Bot 自己那一轮的名单会交给执行器的沙箱，有的是拿改目录权限来实现的，不该动到这一层。 */
const USERS = `${process.env.SystemDrive ?? "C:"}\\Users`;
const NODE_DIR = win32.dirname(process.execPath);

export type WindowsScope = { readable: string[]; denied: string[] };

/** 查盘那边用斜杠，光一个盘符是盘根；策略里要反斜杠，`D:` 说的是「D 盘的当前目录」。 */
const native = (path: string) => (/^[a-z]:$/i.test(path) ? `${path}/` : path).replace(/\//g, "\\");
const isLocal = (path: string | undefined): path is string => !!path && /^[a-z]:/i.test(path);
/** 不分大小写地去重：Windows 上是同一个目录。 */
const distinct = (paths: string[]) => [...new Map(paths.map((path) => [path.toLowerCase(), path])).values()];
const inside = (root: string, path: string) => {
  const rest = win32.relative(root, path);
  return !/^\.\.(\\|$)/.test(rest) && !win32.isAbsolute(rest);
};
const isRoot = (path: string) => win32.dirname(path) === path;

const pathDirs = (pathList: string) => pathList.split(";").map((entry) => entry.trim()).filter((entry) => /^[a-z]:[\\/]/i.test(entry));
/** 范围以外还要到盘上问的。 */
export const commandAsks = (pathList: string): string[] => [USERS, NODE_DIR, ...pathDirs(pathList)];

/** 确实在本机盘上的那个目录或文件的真实位置。 */
function found(disk: DiskSurvey, path: string, kind?: "dir"): string[] {
  const [key, what] = [disk.real[norm(path)], disk.kind[norm(path)]];
  return isLocal(key) && what && (!kind || what === kind) ? [native(key)] : [];
}

/** 一处拒读写在哪；不用写的（在网络上）是空的。 */
function deniable(disk: DiskSurvey, path: string): string[] {
  const edge = disk.edge[path];
  if (edge) return isLocal(edge) ? [native(edge)] : [];
  if (path.startsWith("//")) return [];
  throw new Error(`有不该让 Bot 读到的目录在 ${path.slice(0, 2)} 盘上，而那边现在没接上、没有回应或者问不清楚，挡不住它中途接上来，所以没有挂。过一会儿再试；还是不行就接上它，或者把放在那儿的项目从 Navi 里移走`);
}

/**
 * PATH 上、又不在拒读区里的工具目录。`bin` 这类子目录连上一级一起放（工具的库在旁边），除非上一级里有 Navi 认得的东西 ——
 * 那多半是放项目的地方。装在用户目录里的照样读不到，跟 macOS 一样；只有 Navi 自己用的 node 例外，Windows 上没有别的趁手的脚本工具。
 * `shut` = 这一次不放行的项目：跟它有包含关系的一概不放。
 */
function toolDirs(disk: DiskSurvey, pathList: string, opens: string[], denied: string[], shut: string[]): string[] {
  const usable = (dir: string) => !isRoot(dir) && !shut.some((path) => inside(path, dir) || inside(dir, path));
  const dirs = pathDirs(pathList).flatMap((entry) => found(disk, entry, "dir"))
    .filter((dir) => usable(dir) && !denied.some((root) => inside(root, dir)));
  const homes = dirs.filter((dir) => /^(bin|cmd|scripts)$/i.test(win32.basename(dir))).map((dir) => win32.dirname(dir))
    .filter((dir) => usable(dir) && ![...opens, ...denied].some((path) => inside(dir, path)));
  return [...dirs, ...homes, ...found(disk, NODE_DIR, "dir")];
}

export function windowsScope(confine: WriteConfinement, pathList: string): WindowsScope {
  const { disk } = confine;
  if (!disk) throw new Error("还没查过这些路径在盘上的情况，不能挂");
  const scope = readScope(confine, "win32");
  const shut = new Set(disk.shut.map(({ path }) => path));
  // 已经不在了的开口不写：拒读项可能正好收到它那一层。
  const opens = distinct([scope.root, ...scope.dirs.filter((path) => !shut.has(path)), ...scope.files].flatMap((path) => found(disk, path)));
  const open = new Set(opens.map((path) => path.toLowerCase()));
  const [users] = found(disk, USERS, "dir");
  if (!users) throw new Error(`没能查看 ${USERS} 在盘上的情况，拒读写不进去，所以没有挂。过一会儿再试`);
  const denied = distinct([users, ...scope.denied.flatMap((path) => deniable(disk, path)), ...disk.inside.filter(isLocal).map(native)])
    .filter((path) => !open.has(path.toLowerCase()));
  const refused = new Set(denied.map((path) => path.toLowerCase()));
  const tools = toolDirs(disk, pathList, opens, denied, [...shut].map((path) => native(disk.real[path] ?? path))).filter((path) => !refused.has(path.toLowerCase()));
  return { readable: distinct([...opens, ...tools]), denied };
}

/** 看得见、哨兵却读不到的项目和原因：跟 Bot 自己那一轮一样的，加上在网络上的。 */
export function windowsUnreadable({ protectedPaths, disk }: WriteConfinement): DiskSurvey["shut"] {
  if (!disk) return [];
  const shut = new Set(disk.shut.map(({ path }) => path));
  const far = [...new Set(protectedPaths.map(norm))].filter((path) => !shut.has(path) && !isLocal(disk.real[path]));
  return [...disk.shut, ...far.map((path) => ({ path, why: "它在网络上（或者登记的是共享路径），哨兵的沙箱不通网络。在这台电脑上的话，改成用本机路径登记就能读" }))];
}

/** 哨兵的工作目录用不了的原因。 */
export function windowsCwdProblem({ disk }: WriteConfinement, cwd: string): string | null {
  const at = disk?.real[norm(cwd)];
  if (disk?.kind[norm(cwd)] !== "dir") return `哨兵的工作目录不在了，或者连不上：${cwd}`;
  return isLocal(at) ? null : `哨兵的工作目录在网络上，它的沙箱不通网络：${cwd}`;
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
