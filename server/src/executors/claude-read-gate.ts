// Windows 上 claude 读看得见的东西，有两种情况规则写了放行它还是要问人，`-p` 下没人答就是拒：
//  · 在网络共享里的（`\\主机\共享\…`，或者映射成盘符的）：对网络路径另有一道安全检查；
//  · 名字长得像短名的（`note~1.md`）：分不清是真名还是别的文件的短名，也要问。
// 2.1.292 真机上逐个试过：PreToolUse 钩子说放行压不过这两道检查，`PermissionRequest` 钩子正是替人答的那一个，管用。
// 拒绝规则排在它前面，拒了的根本不来问。
//
// 所以这道钩子只答一种：读，而且到盘上核过，落在看得见的范围里、不在拒读项里。别的一概不表态，等于没人批；钩子起不来、
// 自己出错、等太久也是不表态。它是 claude 起的独立进程，碰盘卡住也卡不到 Navi。进程入口在 claude-read-hook.ts，
// 范围由 write-confine.ts 给。
import { realpathSync } from "node:fs";
import { win32 } from "node:path";
import { selfEntry } from "./self-entry.js";

/** 都用正斜杠、去掉尾斜杠的写法（write-confine.ts `norm`），登记的写法和真实路径都在里面。 */
export interface ReadGateScope { open: string[]; denied: string[] }

export interface PermissionAsk { tool_name?: string; tool_input?: Record<string, unknown>; cwd?: string }

/** 盘上的真实路径；不存在给 null。 */
export type RealPath = (path: string) => string | null;
const onDisk: RealPath = (path) => {
  try {
    return realpathSync.native(/^[a-z]:$/i.test(path) ? `${path}/` : path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

const slashes = (path: string) => path.replace(/\\/g, "/").replace(/(?<=[^/])\/+$/, "");
/** `path` 在 `root` 里的那一段（不分大小写）；不在里面给 null。 */
const inside = (root: string, path: string): string | null => {
  const [a, b] = [root.toLowerCase(), path.toLowerCase()];
  return a === b ? "" : b.startsWith(`${a}/`) ? b.slice(a.length) : null;
};

// 设备前缀（`\\?\`）、数据流（`名字:流`）、尾巴上的点和空格：Windows 上这些不可能是名字的一部分，各程序的读法又不一样，不认。
const NAMEABLE = /^(\/\/[^/?.:][^/:]*|[a-z]:)(\/[^/:]+)*$/i;
const nameable = (path: string) => NAMEABLE.test(path) && !path.split("/").some((part) => /[. ]$/.test(part));

/** 这次读的是哪儿，`tree` = 连里面的一起；说不准给 null。相对路径和 `..` 按 claude 的办法先算掉。 */
function target(ask: PermissionAsk): { path: string; tree: boolean } | null {
  const { file_path: file, path, pattern } = ask.tool_input ?? {};
  const cwd = ask.cwd ?? "";
  const at = (given: unknown, tree: boolean) => typeof given === "string" && given && cwd
    ? { path: slashes(win32.resolve(cwd, given)), tree } : null;
  if (ask.tool_name === "Read") return at(file, false);
  if (ask.tool_name === "Grep") return at(path || cwd, true);
  if (ask.tool_name !== "Glob" || typeof pattern !== "string" || pattern.split(/[\\/]/).includes("..")) return null;
  if (!/^([\\/]|[a-z]:)/i.test(pattern)) return at(path || cwd, true);
  // 整条路径都写在 pattern 里：claude 从通配符之前那一层目录找起，没有通配符就从它所在的目录找起。
  const wild = pattern.search(/[*?[{]/);
  const fixed = wild < 0 ? pattern : pattern.slice(0, wild);
  return at(fixed.slice(0, Math.max(fixed.lastIndexOf("/"), fixed.lastIndexOf("\\")) + 1), true);
}

export function readAllowed(scope: ReadGateScope, ask: PermissionAsk, real: RealPath = onDisk): boolean {
  const asked = target(ask);
  if (!asked || !nameable(asked.path)) return false;
  const found = real(asked.path);
  // 不存在的：没有真实名字可核，像短名的不认，别的照字面放过去，让它自己报「没有这个文件」。
  if (found === null && /~\d/.test(asked.path)) return false;
  const actual = slashes(found ?? asked.path);
  const allowed = [asked.path, actual].every((one) =>
    scope.open.some((open) => inside(open, one) !== null) && !scope.denied.some((denied) => inside(denied, one) !== null));
  if (!allowed || !asked.tree) return allowed;
  // 里面还套着拒读的：claude 在共享里搜出来的路径是按问的那个写法拼的，问的时候中间经过联接，拒读规则就对不上，会一起
  // 带出来。所以拼出来的那一条也得在拒读项里。
  return scope.denied.every((denied) => {
    const tail = inside(actual, denied);
    return tail === null || scope.denied.some((one) => inside(one, asked.path + tail) !== null);
  });
}

/** `--settings` 里的那一段。直接起进程、不经 shell：装没装 Git Bash 都一样。 */
export function readGateHook(scope: ReadGateScope): Record<string, unknown> {
  const [command, ...entry] = selfEntry(import.meta.url, "claude-read-hook");
  return {
    PermissionRequest: [{
      matcher: "Read|Grep|Glob",
      hooks: [{ type: "command", command, args: [...entry, Buffer.from(JSON.stringify(scope)).toString("base64")], timeout: 30 }],
    }],
  };
}
