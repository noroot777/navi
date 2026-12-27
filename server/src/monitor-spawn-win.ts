// Windows 上一条哨兵命令怎么起（monitor-spawn.ts 只在 win32 上用它）。中间多一层 node 中转：
//
//   Navi ─(脱离，没有控制台)→ node 中转 ─(隐藏的控制台)→ cmd / PowerShell → 用户的命令
//
// 为什么不能直接起 cmd：活得过 Navi 重启必须 `detached`（不然 libuv 把它放进 Navi 的作业对象，Navi 一退全被结束，见
// executors/detached-win.ts），而 `detached` 在 Windows 上等于没有控制台。cmd 没有控制台时，它起的每个控制台程序都各自新开
// 一个，输出就写到那里去了 —— 日志里只剩 echo、type 这类 cmd 自己做的事，node、findstr、powershell、npm 一个字都没有。中转
// 自己不需要控制台，由它用 `windowsHide` 起命令：整条命令共用一个看不见的控制台，输出照样落到继承下来的日志文件。
//
// 中转就是 Navi 记的那个 pid：
//  · 停掉和到期是 `taskkill /T` 打在它身上，整棵树一起收；
//  · 退出码原样传回来；
//  · 命令从标准输入领，读到完整的一行才开工 —— 跟 POSIX 那道放行闸是同一件事（monitor-spawn.ts 文件头）；
//  · 命令行里带着脱离壳的记号，重启脚本和桌面版停服务时按它认人、整棵绕开（scripts/platform.mjs 的 `agentWrapPids`）。
//
// 下面几处都是在 Windows 11 26300 上试出来的（test-monitor-windows.ts 在真机上逐条跑）。
import { WINDOWS_WRAP_SUFFIX } from "./executors/detached-win-wrap.js";
import { userShellLaunch } from "./platform.js";

/** 读到一半就断（Navi 没了，或者这次不放行）等于没放行：97 跟 POSIX 那道闸同一个数。 */
export const MONITOR_RELAY = `let line = "";
process.stdin.setEncoding("utf8").on("data", (part) => { line += part; }).on("end", () => {
  if (!line.endsWith("\\n")) process.exit(97);
  const { file, args, env, verbatim } = JSON.parse(line);
  const shell = require("node:child_process").spawn(file, args, {
    stdio: ["ignore", "inherit", "inherit"], windowsHide: true, windowsVerbatimArguments: verbatim, env: { ...process.env, ...env },
  });
  shell.on("error", (error) => { console.error(error.message); process.exit(1); });
  shell.on("exit", (code) => process.exit(code ?? 1));
});`;

/** cmd 一行最多 8191 个字符，外面套的那层要占掉几十个。再长时外层展开成空的，什么都不跑还退 0。 */
const CMD_MAX = 8_000;

/** `timeout /t` 要从键盘读，标准输入不是键盘就当场退出 —— 拿它隔几秒看一次的循环会变成空转。 */
const KEYBOARD_WAIT = /\btimeout(?:\.exe)?\s+(?:\/nobreak\s+)?\/t\s*:?\d/i;

/** `input` 是放行时写进中转标准输入的那一行。 */
export type RelayedLaunch = { file: string; args: string[]; input: string };

export function windowsMonitorLaunch(command: string, logPath: string): RelayedLaunch | { error: string } {
  const { file, args, windowsVerbatimArguments: viaCmd } = userShellLaunch(command);
  if (viaCmd && command.length > CMD_MAX) {
    return { error: `命令太长（${command.length} 个字符）：Windows 的 cmd 一行最多约 ${CMD_MAX} 个，把它写进脚本文件再挂` };
  }
  if (viaCmd && KEYBOARD_WAIT.test(command)) {
    return {
      error: "timeout /t 在哨兵里等不了：它要从键盘读，哨兵的命令没有键盘，会立刻退出。"
        + "换成 ping -n <秒数+1> 127.0.0.1 >nul，或者 powershell -NoProfile -Command \"Start-Sleep <秒数>\"",
    };
  }
  // cmd 只在自己起来的时候看一眼代码页，所以先由外面那个把控制台换成 UTF-8，再起一个跑命令，不然中文进日志是乱码。
  // 命令经环境变量递给里面那个：外面这个展开它的时候已经解析完了，`&`、引号、`%` 一个都不会被它先吃掉。
  const shell = viaCmd
    ? { file, args: ["/d", "/s", "/v:on", "/c", `"chcp 65001>nul & "${file}" /d /s /c "!NAVI_COMMAND!""`], verbatim: true, env: { NAVI_COMMAND: command } }
    : { file, args, verbatim: false, env: {} };
  return {
    file: process.execPath,
    args: ["-e", MONITOR_RELAY, `${logPath}${WINDOWS_WRAP_SUFFIX}`],
    input: `${JSON.stringify(shell)}\n`,
  };
}
