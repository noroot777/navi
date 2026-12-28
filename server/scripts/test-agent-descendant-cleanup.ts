// 一次性 agent 正常退出后,它用 `&` / `start /b` 留下的后台后代也必须被收掉。
// Windows 是本测试的关键平台:父进程死后 ParentProcessId 仍保留旧 pid,只要 RunHandle
// 还没丢,cleanupAfterRun 就能从这个已死根继续遍历。POSIX 同一用例靠继承 fd 追踪。
//
// 另外钉住收尾**不占事件循环**:平台给了异步的圈定读数/下刀(Windows 每问一次要起 PowerShell),
// 收尾和停止都只走异步那一版 —— 同步版在 Windows 上每个回合会让整个 server 停几秒,页面和壳的探活都没答复。
import assert from "node:assert/strict";
import { once } from "node:events";
import { isPidAlive, killTree } from "../src/platform.js";
import { killChild } from "../src/executors/kill.js";
import { registerConfinement, type Confinement } from "../src/executors/kernel-confine.js";
import { cleanupAfterRun, spawnAgent } from "../src/executors/spawn.js";

process.env.NAVI_TEST_AGENT_BIN = process.execPath;

const grandchildCode = "setInterval(() => {}, 1000)";
const rootCode = `
const { spawn } = require("node:child_process");
const stdio = process.platform === "win32"
  ? ["ignore", "ignore", "ignore"]
  : ["ignore", "ignore", "ignore", 3];
const child = spawn(process.execPath, ["-e", ${JSON.stringify(grandchildCode)}], {
  detached: true,
  windowsHide: true,
  stdio,
});
if (!child.pid) process.exit(2);
process.stdout.write(String(child.pid));
child.unref();
`;

const root = spawnAgent(process.cwd(), process.execPath, ["-e", rootCode], "");
let stdout = "";
root.stdout?.setEncoding("utf8");
root.stdout?.on("data", (chunk: string) => { stdout += chunk; });
await once(root, "close");

const grandchildPid = Number(stdout.trim());
assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 1, `拿不到后台孙进程 pid: ${stdout}`);
try {
  assert.equal(isPidAlive(grandchildPid), true, "前置条件:agent 根退出后,后台孙进程确实仍活着");
  await cleanupAfterRun(root);
  assert.equal(isPidAlive(grandchildPid), false, "RunHandle 收尾必须回收已经逃逸的后台孙进程");
  console.log("agent descendant cleanup ok");
} finally {
  if (isPidAlive(grandchildPid)) killTree(grandchildPid, "SIGKILL");
}

{
  const calls: string[] = [];
  const sync = (): never => { throw new Error("走了同步那一版"); };
  const confine: Confinement = {
    id: "fixture", enroll: () => true, preExecEnv: () => null, dispose: () => {},
    read: sync, killAll: sync,
    readAsync: async () => { calls.push("read"); return { kind: "absent", why: "夹具" }; },
    killAllAsync: async (sig) => { calls.push(sig); return 1; },
  };
  const quick = spawnAgent(process.cwd(), process.execPath, ["-e", ""], "");
  registerConfinement(quick, confine);
  quick.stdout?.resume();
  await once(quick, "close");
  await cleanupAfterRun(quick);
  assert.deepEqual(calls, ["read", "SIGTERM", "SIGKILL", "read"], "下刀前读一次、两刀、收尾后再读一次");

  calls.length = 0;
  const live = spawnAgent(process.cwd(), process.execPath, ["-e", grandchildCode], "");
  registerConfinement(live, confine);
  live.stdout?.resume();
  const closed = once(live, "close");
  killChild(live);
  await closed;
  // Windows 上整圈排在根那一刀后面(见 kill.ts 的 `strike`),进程关掉时它可能还没轮到。
  for (let i = 0; i < 200 && !calls.length; i += 1) await new Promise((r) => setTimeout(r, 25));
  assert.equal(calls[0], "SIGTERM");
  console.log("cleanup keeps the event loop free ok");
}
