// Windows 的 Job 圈被「停止」和「收尾」同时用时(server/src/executors/confine-job.ts):
//   · 圈还没建起来,几个一起来的读/下刀都等到建好再动手,不把「还没建好」认成「没建起来」;
//   · 同时来的几刀合成一刀;那一刀没成,下一刀照样真下。
// 在 POSIX 上跑:平台伪造成 win32,PATH 上放一个假 PowerShell(守圈进程晚一会儿才就绪、每一刀要一会儿)。
// 守圈进程的脚本在命令行上(它的标准输入要留着收指令),读和下刀的脚本从标准输入来。
// 真 Job Object 的行为由 test:kernel-confine 在 Windows 上验。
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { FROZEN_CONFINE_TMP_DIR } from "@navi/shared/legacy-names";

if (process.platform === "win32") {
  console.log("confine job concurrency: 假 PowerShell 只在 POSIX 上摆得出来,跳过");
  process.exit(0);
}

const root = mkdtempSync(join(tmpdir(), "navi-confine-job-"));
const bin = join(root, "bin");
const calls = join(root, "calls.log");
const failOnce = join(root, "fail-once");
mkdirSync(bin);
const fake = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const holder = process.argv.includes("-EncodedCommand");
const script = holder ? "" : fs.readFileSync(0, "utf8");
const note = (line) => fs.appendFileSync(${JSON.stringify(calls)}, line + "\\n");
const ready = (name) => fs.existsSync(path.join(${JSON.stringify(join(root, FROZEN_CONFINE_TMP_DIR))}, name.replace(/[^A-Za-z0-9._-]/g, "_") + ".ready"));
const asked = /\\[NaviJob\\]::(List|Terminate)\\('([^']+)'\\)/.exec(script);
if (asked) {
  const built = ready(asked[2]);
  note(asked[1] + " " + (built ? "built" : "missing"));
  setTimeout(() => {
    if (!built) return console.log("err:open:2");
    if (asked[1] === "List") return console.log("pids:");
    if (fs.existsSync(${JSON.stringify(failOnce)})) { fs.rmSync(${JSON.stringify(failOnce)}); return console.log("err:terminate:5"); }
    console.log("ok");
  }, 150);
} else if (holder) {
  setTimeout(() => require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const [op, , , base] = line.split("\\t");
    if (op === "hold") fs.writeFileSync(base + ".ready", "held");
  }), 400);
}
`;
for (const name of ["powershell", "powershell.exe", "pwsh.exe"]) {
  writeFileSync(join(bin, name), fake);
  chmodSync(join(bin, name), 0o755);
}
process.env.TMPDIR = root;
process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
Object.defineProperty(process, "platform", { value: "win32" });

const taken = (): string[] => {
  let text = "";
  try { text = readFileSync(calls, "utf8"); } catch { /* 还没人调过 */ }
  rmSync(calls, { force: true });
  return text.split("\n").filter(Boolean).sort();
};

try {
  const { openJobConfinement } = await import("../src/executors/confine-job.js");
  const { killConfined, readConfined } = await import("../src/executors/kernel-confine.js");

  // 停止任务那一刀不等结果,收尾的读和下刀紧跟着来,此刻圈还没建好
  const early = openJobConfinement("early")!;
  assert.equal(early.enroll(process.pid), true);
  const stop = killConfined(early, "SIGTERM");
  const [read, sweep, stopped] = await Promise.all([readConfined(early), killConfined(early, "SIGTERM"), stop]);
  assert.equal(read.kind, "members", `圈还没建好时来的读要等它建好:${JSON.stringify(read)}`);
  assert.deepEqual([stopped, sweep], [1, 1], "两边拿到的是同一刀的结果");
  assert.deepEqual(taken(), ["List built", "Terminate built"], "同时来的两刀只起一次 PowerShell,没人在圈建好之前动手");
  assert.equal(await killConfined(early, "SIGKILL"), 0, "下成了就不再下");
  assert.deepEqual(taken(), []);

  // 那一刀没成:一起等的都知道没成,之后的补刀照样真下
  const retry = openJobConfinement("retry")!;
  assert.equal(retry.enroll(process.pid), true);
  writeFileSync(failOnce, "");
  assert.deepEqual(await Promise.all([killConfined(retry, "SIGTERM"), killConfined(retry, "SIGTERM")]), [-1, -1]);
  assert.equal(await killConfined(retry, "SIGKILL"), 1, "上一刀没成,补刀不能被当成重复跳过");
  assert.deepEqual(taken(), ["Terminate built", "Terminate built"]);
  console.log("confine job concurrency ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
