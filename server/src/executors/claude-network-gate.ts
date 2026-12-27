// Windows 上看得见的项目放在网络共享里（`\\主机\共享\…`，或者映射成盘符的）时，claude 读它要过的那道关。
//
// claude 对网络路径多一道安全检查：要读的路径（或它解开之后的真实路径）以 `\\` 开头就要问人，权限规则里写了放行也照问，
// `-p` 下没人答就是拒。2.1.292 真机上逐个试过：PreToolUse 钩子说放行压不过这道检查；`PermissionRequest` 钩子正是替人答的
// 那一个，管用。拒绝规则排在它前面，拒了的根本不来问。
//
// 所以这道钩子只答一种：读，而且落在看得见的网络项目里、不在拒读项里。别的一概不表态，等于没人批。钩子起不来、
// 自己出错也是不表态。进程入口在 claude-network-hook.ts，范围由 write-confine.ts 给。
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { realPath } from "./agy-scope-gate.js";

/** 都用正斜杠、去掉尾斜杠的写法（write-confine.ts `norm`）。 */
export interface NetworkScope { open: string[]; denied: string[] }

export interface PermissionAsk { tool_name?: string; tool_input?: Record<string, unknown>; cwd?: string }

const slashes = (path: string) => path.replace(/\\/g, "/").replace(/(?<=[^/])\/+$/, "");
const isNetwork = (path: string) => path.startsWith("//");
const parentOf = (path: string) => /^(\/\/[^/]+\/[^/]+|[a-z]:)\/.+/i.test(path) ? path.slice(0, path.lastIndexOf("/")) : null;
const holds = (root: string, path: string) => {
  const [a, b] = [root.toLowerCase(), path.toLowerCase()];
  return a === b || b.startsWith(`${a}/`);
};

/** 这个路径在网络上：自己就是共享路径，或者是映射盘，解开之后才是。 */
export const onNetwork = (path: string, real: (path: string) => string = realPath) => isNetwork(path) || isNetwork(slashes(real(path)));

/** 同一个东西换个名字写（设备前缀、数据流、短名、尾巴上的点和空格、`..`）一律不认：按字面比不出它落在哪。 */
const PLAIN = /^(\/\/[^/?.:][^/:]*|[a-z]:)(\/[^/:]+)*$/i;
const plain = (path: string) => PLAIN.test(path) && !path.split("/").some((part) => /[. ]$|~\d/.test(part));

/** 这次读的是哪儿；说不准给 null。 */
function target(ask: PermissionAsk): string | null {
  const { file_path: file, path, pattern } = ask.tool_input ?? {};
  const base = typeof path === "string" && path ? path : ask.cwd;
  if (ask.tool_name === "Read") return typeof file === "string" ? slashes(file) : null;
  if (ask.tool_name === "Grep") return base ? slashes(base) : null;
  if (ask.tool_name !== "Glob" || typeof pattern !== "string") return null;
  const glob = pattern.replace(/\\/g, "/");
  if (glob.split("/").some((part) => part.includes(".."))) return null;
  if (!/^(\/|[a-z]:)/i.test(glob)) return base ? slashes(base) : null;
  // 整条路径都写在 pattern 里：从通配符之前那一层算起。
  const wild = glob.search(/[*?[\]{}()!]/);
  return slashes(wild < 0 ? glob : glob.slice(0, glob.lastIndexOf("/", wild)));
}

export function networkReadAllowed(scope: NetworkScope, ask: PermissionAsk, real: (path: string) => string = realPath): boolean {
  const path = target(ask);
  if (!path || !plain(path)) return false;
  return [path, slashes(real(path))].every((one) =>
    scope.open.some((open) => holds(open, one)) && !scope.denied.some((denied) => holds(denied, one)));
}

/** 目录在盘上的编号。读不到、文件系统不给，都是 null。 */
export type FileId = (path: string) => { dev: bigint; ino: bigint } | null;
export function fileIds(): FileId {
  const seen = new Map<string, ReturnType<FileId>>();
  return (path) => {
    const known = seen.get(path);
    if (known !== undefined) return known;
    let id: ReturnType<FileId> = null;
    try {
      const { dev, ino } = statSync(/^[a-z]:$/i.test(path) ? `${path}/` : path, { bigint: true });
      id = ino ? { dev, ino } : null;
    } catch { /* 不存在、连不上 */ }
    seen.set(path, id);
    return id;
  };
}

/** NTFS 卷的根目录：每个卷上编号都一样。 */
const isVolumeRoot = (ino: bigint) => (ino & 0xffff_ffff_ffffn) === 5n;

/**
 * 拒读项里落在开口之内、登记的写法却看不出来的，换成开口那边的写法给出来。同一个目录在 Windows 上能有好几个名字
 * （`D:\x`、`\\主机\d$\x`、映射盘、换一个共享名），解开真实路径也归不到一处，只有盘上的编号是同一个。
 */
export function hiddenUnderOtherNames(
  opens: readonly string[], hidden: readonly string[], idOf: FileId, remote: (path: string) => boolean = onNetwork,
): string[] {
  const ids = opens.flatMap((open) => { const id = idOf(open); return id ? [{ open, id }] : []; });
  const found = new Set<string>();
  for (const path of hidden) {
    for (let at = parentOf(path); at; at = parentOf(at)) {
      const id = idOf(at);
      for (const one of id ? ids : []) {
        if (one.id.ino !== id!.ino) continue;
        // 有的文件服务器每个共享各报一个卷号：两边都隔着网络时只比编号，宁可多挡。
        if (one.id.dev === id!.dev || (!isVolumeRoot(id!.ino) && remote(one.open) && remote(path))) found.add(one.open + path.slice(at.length));
      }
    }
  }
  return [...found];
}

/** `--settings` 里的那一段。直接起进程、不经 shell：装没装 Git Bash 都一样。源码直跑（tsx）时把加载器参数一起带上。 */
export function networkReadHook(scope: NetworkScope): Record<string, unknown> {
  const source = import.meta.url.endsWith(".ts");
  const entry = fileURLToPath(new URL(source ? "./claude-network-hook.ts" : "./claude-network-hook.js", import.meta.url));
  const loader = source ? process.execArgv.filter((arg) => !arg.startsWith("--inspect")) : [];
  return {
    PermissionRequest: [{
      matcher: "Read|Grep|Glob",
      hooks: [{ type: "command", command: process.execPath, args: [...loader, entry, Buffer.from(JSON.stringify(scope)).toString("base64")], timeout: 30 }],
    }],
  };
}
