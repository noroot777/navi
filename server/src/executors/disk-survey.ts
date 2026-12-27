// Windows 上起跑前要到盘上问的几件事：每个路径的真实位置、看得见的项目里套着哪些换了写法登记的隐藏目录。
//
// 路径可能在网络上，问一次要多久没有上限（关着的主机要等 21 秒，连得上却不答的更久），所以**一次都不在 Navi 自己的进程里
// 问**：主线程一等整个 Navi 就停，放进 node 的异步文件调用也会把那几个文件线程占光。全交给一个子进程（disk-survey-child.ts），
// 到点就杀，答了多少用多少，没答的那几处这一轮不给读、告诉 Bot 为什么。
import { spawn } from "node:child_process";
import { selfEntry } from "./self-entry.js";

const WAIT_MS = 4000;
const THREADS = 128;

export interface SurveyInput { opens: string[]; hidden: string[]; others: string[] }

/** 子进程一行一条，谁先问出来谁先说。 */
export type SurveyLine =
  /** 这个路径的真实位置；`there` = 确实在盘上，`numbered` = 文件系统给了编号。 */
  | { path: string; real: string; there: boolean; numbered: boolean }
  /** `hidden` 在不在 `open` 里比完了；在的话给出它在里面的那一段。 */
  | { open: string; hidden: string; tails: string[] };

export interface DiskSurvey {
  /** 路径 → 真实位置。没答的不在里面。 */
  real: Record<string, string>;
  /** 换成开口的写法之后的隐藏目录。 */
  alsoHidden: string[];
  /** 这一轮读不了的开口和原因。 */
  shut: { path: string; why: string }[];
}

/** 网络路径是 `//主机`，盘符是 `z:`。 */
const siteOf = (path: string) => /^(\/\/[^/]+|[a-z]:)/i.exec(path.replace(/\\/g, "/"))?.[0].toLowerCase() ?? "";
const isHost = (site: string) => site.startsWith("//");

/** `silent` = 没答的那些是为什么。 */
export function readSurvey(input: SurveyInput, lines: readonly SurveyLine[], silent: string): DiskSurvey {
  const real: Record<string, string> = {};
  const there = new Map<string, boolean>();
  const compared = new Set<string>();
  const alsoHidden = new Set<string>();
  const pair = (open: string, hidden: string) => `${open}\n${hidden}`;
  for (const line of lines) if ("path" in line) {
    real[line.path] = line.real;
    if (line.there) there.set(line.path, line.numbered);
  }
  for (const line of lines) if ("open" in line) {
    compared.add(pair(line.open, line.hidden));
    for (const tail of line.tails) for (const open of [line.open, real[line.open] ?? line.open]) alsoHidden.add(open.replace(/[\\/]+$/, "") + tail);
  }
  const shut = input.opens.flatMap((open) => {
    if (!(open in real)) return [{ path: open, why: silent }];
    if (!there.has(open)) return [{ path: open, why: "打不开，可能不在了或者连不上" }];
    const site = siteOf(real[open]);
    if (!isHost(site)) return [];
    if (!there.get(open)) return [{ path: open, why: "那边的文件系统不给目录编号，没法确认里面哪些不该看" }];
    // 有隐藏目录没比完：只有可能在同一台主机上时才算数。映射盘没回应就不知道它在哪台上。
    const unsure = input.hidden.some((hidden) =>
      !compared.has(pair(open, hidden)) && (!isHost(siteOf(hidden)) || siteOf(hidden) === site));
    return unsure ? [{ path: open, why: "同一处有别的目录没有回应，没法确认里面哪些不该看" }] : [];
  });
  return { real, alsoHidden: [...alsoHidden], shut };
}

export async function surveyDisk(input: SurveyInput, waitMs = WAIT_MS): Promise<DiskSurvey> {
  const lines: SurveyLine[] = [];
  let silent = "没能查看它在盘上的情况";
  await new Promise<void>((done) => {
    const [command, ...args] = selfEntry(import.meta.url, "disk-survey-child");
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: { ...process.env, UV_THREADPOOL_SIZE: String(THREADS) } });
    // 卡在系统调用里的进程杀了也未必马上走，不等它。
    const end = () => { clearTimeout(timer); child.kill("SIGKILL"); child.stdout.destroy(); child.unref(); done(); };
    const timer = setTimeout(() => { silent = `等了 ${waitMs / 1000} 秒没有回应`; end(); }, waitMs);
    let rest = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      const parts = (rest + chunk).split("\n");
      rest = parts.pop() ?? "";
      for (const part of parts) lines.push(JSON.parse(part) as SurveyLine);
    });
    child.on("error", end).on("close", end);
    child.stdin.on("error", () => { /* 没起来，error / close 会收尾 */ }).end(JSON.stringify(input));
  });
  return readSurvey(input, lines, silent);
}
