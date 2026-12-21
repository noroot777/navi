// 模块解析钩子，给 test-server-assembly.ts 用（经 `node --import` 挂进被测的 server 进程）：
//   · NAVI_ASSEMBLY_TRACE=<文件>：每解析到一个模块就把它的 URL 记一行 —— 「没加载」就一定「没启动」；
//   · NAVI_ASSEMBLY_HIDE_NODE_PTY=1：解析 node-pty 时报「找不到包」，等于这份安装里没有它
//     （import 和 require 都拦：registerHooks 是同线程同步钩子，两条路都经过它）。
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

const trace = process.env.NAVI_ASSEMBLY_TRACE;
const hidePty = process.env.NAVI_ASSEMBLY_HIDE_NODE_PTY === "1";

registerHooks({
  resolve(specifier, context, next) {
    if (hidePty && (specifier === "node-pty" || specifier.startsWith("node-pty/"))) {
      throw Object.assign(new Error(`Cannot find package 'node-pty'（测试把它藏起来了）`), { code: "ERR_MODULE_NOT_FOUND" });
    }
    const resolved = next(specifier, context);
    if (trace) appendFileSync(trace, `${resolved.url} <- ${context.parentURL ?? ""}\n`);
    return resolved;
  },
});
