// test-bot-monitor.ts 交给两份攻防（bot-monitor-posix-cases.ts、bot-monitor-win-cases.ts）的台子。
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { commandSandboxAsks, confinedShellLaunch } from "../src/executors/command-confine.js";
import { withDiskSurvey, type WriteConfinement } from "../src/executors/write-confine.js";

/** Windows 上，拒读区里面的脚本要带着这两个参数跑（command-confine-win-policy.ts 文件头）。 */
export const NODE_FLAGS = "--preserve-symlinks --preserve-symlinks-main";

/** 自己写的一份范围，照生产那样先把盘上的事问好。 */
export const surveyed = (confine: WriteConfinement) => withDiskSurvey(confine, process.platform, commandSandboxAsks());

export type Ran = { code: number | null; out: string };
export type Running = { pid: number; done: Promise<Ran>; output: () => string };
export type ConfineStage = {
  stage: string;
  /** Bot 的家目录，哨兵的工作目录。 */
  home: string;
  /** 看得见的项目、看不见的项目、套在看得见的项目里的看不见的子项目。各有一份 notes.txt。 */
  visible: string;
  hidden: string;
  inner: string;
  writesHome: boolean;
  /** 关进沙箱里跑，跑完给退出码和输出。 */
  run: (command: string) => Promise<Ran>;
  /** 同上，起了就回。 */
  begin: (command: string) => Running;
};

/** 跟 monitor-spawn.ts 同一种起法：标准输出、标准错误都指向一个沙箱里读不到的日志文件。 */
export function confinedRunner(confine: WriteConfinement, stage: string, home: string): Pick<ConfineStage, "run" | "begin"> {
  let runs = 0;
  const begin = (command: string): Running => {
    const logPath = join(stage, `probe-${++runs}.log`);
    const fd = openSync(logPath, "w");
    const launch = confinedShellLaunch(command, confine, logPath);
    const child: ChildProcess = spawn(launch.file, launch.args, {
      cwd: home, env: { ...process.env, ...launch.env }, detached: true,
      stdio: launch.input === undefined ? ["ignore", fd, fd, "ignore", ...launch.fds] : ["pipe", fd, fd],
    });
    for (const mine of [fd, ...launch.fds]) closeSync(mine);
    const output = () => readFileSync(logPath, "utf8");
    const done = new Promise<Ran>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, out: output() }));
    });
    child.stdin?.on("error", () => { /* 起动器先没了：看退出码 */ });
    child.stdin?.end(launch.input);
    return { pid: child.pid!, done, output };
  };
  return { begin, run: (command) => begin(command).done };
}
