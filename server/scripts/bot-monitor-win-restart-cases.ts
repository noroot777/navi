// test-bot-monitor.ts 的 Windows 那一份里，停服务这一组：重启脚本和桌面版停服务都走 scripts/platform.mjs 的
// `killServerProcess`，它结束旧服务的整棵后代。挂着的哨兵（Bot 的、普通的）要活过这一刀，之后照样收得干净。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isPidAlive, killTree } from "../src/platform.js";
import type { WriteConfinement } from "../src/executors/write-confine.js";
import type { ConfineStage } from "./bot-monitor-stage.js";

type Job = { command: string; cwd: string; logPath: string; confine: WriteConfinement | null };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (label: string, probe: () => boolean, timeoutMs = 30_000) => {
  for (const deadline = Date.now() + timeoutMs; !probe(); await sleep(150)) assert.ok(Date.now() < deadline, `等不到：${label}`);
};
const containers = () => readdirSync(join(process.env.LOCALAPPDATA!, "Packages")).filter((name) => /^sandbox\./i.test(name));

/** 扮旧服务：照单子起哨兵、放行，把 pid 写回去，然后一直开着。 */
export async function hostMonitors(jobsPath: string): Promise<never> {
  const { spawnMonitor } = await import("../src/monitor-spawn.js");
  const pids = (JSON.parse(readFileSync(jobsPath, "utf8")) as Job[]).map((job) => {
    const spawned = spawnMonitor(job);
    if ("error" in spawned) throw new Error(spawned.error);
    spawned.release();
    return spawned.pid;
  });
  writeFileSync(`${jobsPath}.pids`, JSON.stringify(pids));
  setInterval(() => {}, 60_000);
  return new Promise<never>(() => {});
}

export async function runWindowsRestartCases({ stage, home }: ConfineStage, confine: WriteConfinement): Promise<void> {
  const { killServerProcess } = await import("../../scripts/platform.mjs");
  const before = containers();
  const beat = `powershell -NoProfile -Command "while(1){'beat pid='+$PID; Start-Sleep -Milliseconds 300}"`;
  const jobs: Job[] = [
    { command: beat, cwd: home, logPath: join(stage, "restart-bot.log"), confine },
    { command: beat, cwd: stage, logPath: join(stage, "restart-plain.log"), confine: null },
  ];
  const jobsPath = join(stage, "restart-jobs.json");
  writeFileSync(jobsPath, JSON.stringify(jobs));
  const log = (job: Job) => existsSync(job.logPath) ? readFileSync(job.logPath, "utf8") : "";
  const host = spawn(process.execPath, [...process.execArgv, process.argv[1]!, "host", jobsPath], { stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
  let pids: number[] = [];
  try {
    await waitFor("两条都在写", () => jobs.every((job) => log(job).includes("beat")));
    pids = JSON.parse(readFileSync(`${jobsPath}.pids`, "utf8")) as number[];
    assert.equal(killServerProcess(host.pid), "selective");
    await waitFor("旧服务停了", () => !isPidAlive(host.pid!));
    for (const [index, job] of jobs.entries()) {
      const what = job.confine ? "Bot 的哨兵" : "普通哨兵";
      assert.ok(isPidAlive(pids[index]!), `${what}没跟旧服务一起被结束`);
      const size = log(job).length;
      await waitFor(`${what}接着写`, () => log(job).length > size + 40);
    }
    const inner = jobs.map((job) => Number(/pid=(\d+)/.exec(log(job))![1]));
    for (const pid of pids) killTree(pid, "SIGKILL");
    await waitFor("按记下的 pid 收得掉整棵", () => [...pids, ...inner].every((pid) => !isPidAlive(pid)));
    await waitFor("运行身份的目录由系统删掉", () => containers().every((name) => before.includes(name)));
  } finally {
    for (const pid of [host.pid!, ...pids]) if (isPidAlive(pid)) killTree(pid, "SIGKILL");
  }
}
