// node-pty 是终端唯一的原生依赖，**第一次开终端时才加载**（docs/hub.md 10.1）。
//
// 顶层 import 的话，它缺了或者编坏了，整个 server 都起不来 —— 而大多数实例用不着终端：
// Linux 服务器版的包里干脆不带它，Hub 用法压根不挂终端路由；桌面版和源码检出在它坏掉时
// 也该照样能用，只是终端那几项报清楚的错。
//
// 用 require 而不是 import()：node-pty 是 CommonJS，同步取得到，`create()` 这类同步入口
// 不用改签名。失败不缓存，装好以后不用重启就能再试。Windows 上主进程不经这里：那边由隔离
// 子进程（terminal-pty-worker.ts）自己加载它。
import { createRequire } from "node:module";
import type * as NodePty from "node-pty";

const require = createRequire(import.meta.url);
let loaded: typeof NodePty | null = null;

/** 终端组件缺失或坏掉。路由据此回 503，而不是笼统的 500。 */
export class TerminalUnavailableError extends Error {
  constructor(cause: unknown) {
    const missing = (cause as { code?: string } | null)?.code === "MODULE_NOT_FOUND"
      || (cause as { code?: string } | null)?.code === "ERR_MODULE_NOT_FOUND";
    super(missing
      ? "这份 Navi 没有装终端组件（node-pty），终端和常用命令用不了"
      : `终端组件（node-pty）加载失败，终端和常用命令用不了：${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "TerminalUnavailableError";
  }
}

/** 取 node-pty；没有就抛 TerminalUnavailableError。 */
export function nodePty(): typeof NodePty {
  if (loaded) return loaded;
  try { loaded = require("node-pty") as typeof NodePty; }
  catch (error) { throw new TerminalUnavailableError(error); }
  return loaded;
}
