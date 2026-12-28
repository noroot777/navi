// Windows 上那层「活得过 navi」的壳(POSIX 那边是白送的 `/bin/sh -c`)。
//
// 为什么非得有个壳。落盘输出本身不需要它 —— Node 的 `stdio` 直接收文件描述符,CLI 的
// stdout/stderr 就字节原样落在文件上。但另外两件事**只有一个活过 navi 的进程做得到**:
//
//   ① **退出码。** rc 只能由「观察到退出的那个人」写。让 navi 写,就等于「navi 恰好不在的
//      那一两秒里退出 = 退出码永久丢失」——而重启后接回的那一侧手上没有 ChildProcess,
//      它只认 rc 文件。POSIX 不吃这个亏正是因为写 rc 的是 shell,不是 navi。
//   ② **可重连 stdin。** 原生引导回合要一直往 CLI 的 stdin 里塞后续消息。navi 一死,匿名
//      管道的写端就没了,CLI 当场收到 EOF —— 它会把当前这一轮跑完,但这一轮再也引导不动,
//      而「重启后还能接着引导」本来就是 POSIX 那边 FIFO 换来的东西。
//
// 为什么是 node 而不是 cmd.exe / PowerShell:
//   · `cmd /c "<prog> <args> >>out 2>>err & <写 rc>"` 要把程序和参数拼成**一条命令行**再
//     让 cmd 解析一轮(win-command.ts 顶部那三条规则),而退出码还得靠 `%%errorlevel%%` /
//     `/v:on` 这类花招 —— 后者一开,参数里任何一个 `!` 都会被吃掉;
//   · PowerShell 的 `>>` 在 5.1 上写 UTF-16,且启动要几百毫秒;
//   · node 这条路**压根不拼命令行**:程序和参数照旧由 `spawn` 逐个交给内核,壳里把它们
//     原样转手。代价是一个常驻 node(约 35–45 MB),换来的是跟 POSIX 一字不差的契约。
//     navi 自己就是 node,所以没有新依赖;CLI 里有一半(claude)本来也是 node。
//
// 壳的源码落在数据根底下(`windowsWrapScript`),而不是打进 dist 或塞进 `node -e`:前者在 `tsx`
// 跑源码的开发态下不存在,后者会把两千字的脚本原样挂进进程命令行。`.cjs` 后缀是为了不受最近
// 那个 package.json 的 `type` 影响。
//
// ── 壳的命令行每一轮都是同一条 `node <壳>`,要跑什么写在文件里 ─────────────────────
//
// Windows 创建进程时先把命令行交给杀毒软件查,查完 `CreateProcess` 才返回,这一段占着 navi 的
// 事件循环(异步 `spawn` 也躲不掉,同 powershell-run.ts 顶部)。CLI 的参数以前跟在壳后面,里头有
// 会话号、运行目录,每轮都是没见过的。真机(2026-12-28,Defender)上起壳那一下:
//
//   · 带着 claude 的整串参数:每轮 390~460 毫秒;
//   · 只有壳的路径:全新的进程里头一次 5~11 毫秒,第二次起 2~6 毫秒 —— 所以不用另外预热。
//
// 参数于是走 `<rc>.launch.json`。CLI 自己那条命令行照旧要查,停的是壳,不是 navi。

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DetachedPaths } from "./detached-child.js";
import { DATA_DIR } from "../paths.js";
import { FROZEN_WINDOWS_AGENT_WRAP_SUFFIX, FROZEN_WINDOWS_STDIN_PIPE_PREFIX } from "@navi/shared/legacy-names";

/**
 * 壳脚本的文件名后缀。**这不只是个文件名,它是一个对外可见的记号**:壳的路径原样挂在它自己
 * 的命令行上,于是进程表里能一眼认出「这个进程是一个活得过 navi 的 agent 壳」。
 *
 * `scripts/platform.mjs` 的重启那一刀就靠它:`killServerProcess` 按这个后缀认人并无条件
 * 绕开,不依赖控制面给的保护名单 —— 那份名单是**上一时刻**的快照,合不上后一刻的进程表
 * (第 1 轮审查 F2)。两份常量由 `server/scripts/test-win-launch.ts` 钉在一起,改名字那边
 * 会当场红。
 */
export const WINDOWS_WRAP_SUFFIX = FROZEN_WINDOWS_AGENT_WRAP_SUFFIX;

/** 壳用到的几个派生路径。都从 rc 派生,所以不往 DB 加列(跟 POSIX 的 FIFO 同一套做法)。 */
export function windowsWrapPaths(paths: DetachedPaths): {
  launch: string;
  pipeMarker: string;
  pipeName: string;
  state: string;
  ownership: string;
} {
  // 管道名必须**跨重启稳定**(接回那一侧要按它找回来),又必须每次运行唯一 ——
  // rc 路径恰好两样都满足:它带着 sessionId 和回合起点。
  const id = createHash("sha1").update(paths.rc).digest("hex").slice(0, 20);
  return {
    launch: `${paths.rc}.launch.json`,
    // 存在性判定走**文件**而不是管道本身:`existsSync` 对 `\\.\pipe\…` 的行为跨 Node 版本
    // 不好保证,而这个文件由壳自己在收尾时删掉 —— 它在 = 管道还有人守着。
    pipeMarker: `${paths.rc}.stdin.pipe`,
    pipeName: `\\\\.\\pipe\\${FROZEN_WINDOWS_STDIN_PIPE_PREFIX}${id}`,
    state: `${paths.rc}.stdin.json`,
    ownership: `${paths.rc}.ownership.json`,
  };
}

/** 这一轮要跑什么(`NAVI_LAUNCH` 指着的那个文件)。里头是整串参数,壳读完就删。 */
export type WindowsWrapLaunch = { file: string; args: string[]; verbatim: boolean };

/**
 * 壳的源码。约定走环境变量,要跑的程序和参数走 `NAVI_LAUNCH` 指着的文件(见文件头)。
 *
 * 几个不显眼但必须这么写的地方:
 *  · 壳自己的 stdout/stderr 不回 navi(回了就又多一条「navi 一死就 EPIPE」的绑定),
 *    它只把自己的故障附到 err 文件末尾,带 `[navi-wrap]` 前缀便于跟 CLI 的输出分辨;
 *  · navi 的 stdin 结束(重启)**不得**连带结束 CLI 的 stdin —— 那正是 ② 要防的 EOF;
 *  · rc 先写、再退出:接回那一侧看到「壳没了」时 rc 必定已经在盘上(跟 POSIX 的
 *    `printf %s $? >rc; exit` 同一个顺序)。
 */
export const WINDOWS_WRAP_SOURCE = String.raw`
const { spawn } = require("node:child_process");
const { appendFileSync, closeSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } = require("node:fs");
const net = require("node:net");

const OUT = process.env.NAVI_OUT;
const ERR = process.env.NAVI_ERR;
const RC = process.env.NAVI_RC;
const PIPE = process.env.NAVI_IN || "";
const MARKER = process.env.NAVI_IN_MARKER || "";
const KEEP = process.env.NAVI_KEEP_STDIN === "1";
const STATE = process.env.NAVI_STDIN_STATE;
const OWNERSHIP = process.env.NAVI_OWNERSHIP;
const LAUNCH = process.env.NAVI_LAUNCH;
delete process.env.NAVI_LAUNCH; // 只说给壳听:CLI 和它的后代不该拿到一个已经删掉的路径

const gripe = (msg) => { try { appendFileSync(ERR, "[navi-wrap] " + msg + "\n"); } catch { /* 盘满 */ } };
const persist = (path, value) => {
  writeFileSync(path + ".tmp", JSON.stringify(value));
  renameSync(path + ".tmp", path);
};
const state = (status, error) => {
  try { persist(STATE, { supported: KEEP, status, error }); }
  catch (e) { gripe("写输入状态失败:" + e.message); }
};

// CLI 压根没起来:明说「没有执行进程」,收尾才不会一直等一份永远补不上的归属证据。
const quit = (rc, msg) => {
  gripe(msg);
  try { persist(OWNERSHIP, { status: "none" }); } catch { /* 盘满 */ }
  try { writeFileSync(RC, String(rc)); } catch { /* 盘满 */ }
  process.exit(rc);
};

let launch;
try { launch = JSON.parse(readFileSync(LAUNCH, "utf8")); }
catch (e) { quit(126, "读不到要跑的命令:" + e.message); }
try { unlinkSync(LAUNCH); } catch { /* 正被杀毒软件占着:留着不碍事,不值得为它不跑 */ }

let out, err;
try {
  out = openSync(OUT, "a");
  err = openSync(ERR, "a");
} catch (e) { quit(126, "打不开输出文件:" + e.message); }

const from = Date.now();
let child;
try {
  child = spawn(launch.file, launch.args, {
    stdio: ["pipe", out, err],
    windowsHide: true,
    windowsVerbatimArguments: launch.verbatim,
  });
} catch (e) { quit(127, "起不来:" + e.message); } // 参数太长之类是当场抛的,不走下面的 error 事件
const ownership = { wrapperPid: process.pid, pid: child.pid, from, bornBefore: Date.now(), exitedAt: null };
try { persist(OWNERSHIP, ownership); }
catch (e) { gripe("写执行进程归属失败:" + e.message); child.kill(); process.exit(126); }
// 句柄已经随 spawn 复制进子进程,壳这一侧留着只是多占一个。
closeSync(out);
closeSync(err);

child.stdin.on("error", () => {});
// end:false 时 navi 重启只是让这条管道断开,CLI 的 stdin 不受影响(可重连的全部意义)。
process.stdin.on("error", () => {});
process.stdin.pipe(child.stdin, { end: !KEEP });

let server = null;
if (KEEP && PIPE) {
  server = net.createServer((conn) => {
    conn.on("error", () => {});
    conn.pipe(child.stdin, { end: false });
  });
  server.on("error", (e) => { gripe("具名管道起不来:" + e.message); state("failed", e.message); });
  server.listen(PIPE, () => {
    state("ready");
    if (MARKER) { try { writeFileSync(MARKER, PIPE); } catch (e) { gripe("写管道标记失败:" + e.message); } }
  });
}

let done = false;
const finish = (rc) => {
  if (done) return;
  done = true;
  ownership.exitedAt = Date.now();
  try { persist(OWNERSHIP, ownership); } catch (e) { gripe("写执行进程退出证据失败:" + e.message); }
  state("closed");
  try { writeFileSync(RC, String(rc)); } catch (e) { gripe("写 rc 失败:" + e.message); }
  if (MARKER) { try { unlinkSync(MARKER); } catch { /* 本来就没写出来 */ } }
  try { server && server.close(); } catch { /* ignore */ }
  // Windows 的退出码可以是 0xC0000005 这种大数,node 的 exit 只带低 8 位 ——
  // 真值在 rc 文件里,接回那一侧认的也是它。
  process.exit(rc & 0xff);
};

child.on("error", (e) => { gripe("起不来:" + e.message); finish(127); });
child.on("exit", (code, signal) => finish(code === null || code === undefined ? (signal ? 1 : 0) : code));
`;

const wrapScript = join(DATA_DIR, "agent-wrap",
  `${createHash("sha1").update(WINDOWS_WRAP_SOURCE).digest("hex").slice(0, 12)}${WINDOWS_WRAP_SUFFIX}`);

/**
 * 壳脚本在哪(没有就写一份)。路径里带着源码的摘要:同一版 navi 每一轮都是同一个路径,换了版本就换
 * 一个文件 —— 不会改到别的版本正要读的那一份。写不进去就抛,调用方如实报起不来。
 */
export function windowsWrapScript(): string {
  try {
    if (readFileSync(wrapScript, "utf8") === WINDOWS_WRAP_SOURCE) return wrapScript;
  } catch { /* 还没写过 */ }
  mkdirSync(dirname(wrapScript), { recursive: true });
  const partial = `${wrapScript}.${randomUUID()}.tmp`;
  writeFileSync(partial, WINDOWS_WRAP_SOURCE);
  renameSync(partial, wrapScript);
  return wrapScript;
}
