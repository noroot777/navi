// Windows 上起跑前要到盘上问的几件事：每个路径的真实位置、看得见的项目里套着哪些换了写法登记的隐藏目录。
//
// 路径可能在网络上，问一次要多久没有上限（关着的主机要等 21 秒，连得上却不答的更久），所以**一次都不在 Navi 自己的进程里
// 问**：主线程一等整个 Navi 就停，放进 node 的异步文件调用也会把那几个文件线程占光。全交给一个子进程（disk-survey-child.ts），
// 到点就杀。
//
// 一个项目要开放，得跟**每一个**隐藏目录都核过、确认了套没套在它里面。差一个没核清（主机不通、盘没接上、到点了），这一轮就
// 不给读，并告诉 Bot 为什么：在不在同一台主机、是不是本地盘都不能替它作证，同一个目录换个主机名、换个盘符照样通得到。
import { spawn } from "node:child_process";
import { selfEntry } from "./self-entry.js";

const WAIT_MS = 4000;
const THREADS = 128;

export interface SurveyInput { opens: string[]; hidden: string[]; others: string[] }

/** 子进程一行一条，谁先问出来谁先说。 */
export type SurveyLine =
  /** 这个路径的真实位置（问不出来是 null）；`there` = 确实在盘上，`numbered` = 文件系统给了编号。 */
  | { path: string; real: string | null; there: boolean; numbered: boolean }
  /** `hidden` 在不在 `open` 里核清了；在的话给出它在里面的那一段。核不清的没有这一行。 */
  | { open: string; hidden: string; tails: string[] };

export interface DiskSurvey {
  /** 路径 → 真实位置。没问出来的不在里面。 */
  real: Record<string, string>;
  /** 换成开口的写法之后的隐藏目录。 */
  alsoHidden: string[];
  /** 这一轮读不了的开口和原因。 */
  shut: { path: string; why: string }[];
}

/** 网络路径是 `//主机`，盘符是 `z:`。 */
const siteOf = (path: string) => /^(\/\/[^/]+|[a-z]:)/i.exec(path)?.[0].toLowerCase() ?? path;

/** `silent` = 没答的那些是为什么。 */
export function readSurvey(input: SurveyInput, lines: readonly SurveyLine[], silent: string): DiskSurvey {
  const real: Record<string, string> = {};
  const answered = new Map<string, { there: boolean; known: boolean }>();
  const compared = new Set<string>();
  const alsoHidden = new Set<string>();
  const pair = (open: string, hidden: string) => `${open}\n${hidden}`;
  for (const line of lines) if ("path" in line) {
    if (line.real !== null) real[line.path] = line.real;
    answered.set(line.path, { there: line.there, known: line.numbered && line.real !== null });
  }
  for (const line of lines) if ("open" in line) {
    compared.add(pair(line.open, line.hidden));
    for (const tail of line.tails) for (const open of [line.open, real[line.open] ?? line.open]) alsoHidden.add(open + tail);
  }
  const shut = input.opens.flatMap((open) => {
    const answer = answered.get(open);
    if (!answer) return [{ path: open, why: silent }];
    if (!answer.there) return [{ path: open, why: "打不开，可能不在了或者连不上" }];
    if (!answer.known) return [{ path: open, why: "那边的文件系统说不清它的真实位置或者编号，没法确认里面哪些不该看" }];
    // 只说在哪个盘、哪台主机上：是什么项目不该让 Bot 知道。
    const unsure = [...new Set(input.hidden.filter((hidden) => !compared.has(pair(open, hidden))).map(siteOf))];
    return unsure.length ? [{ path: open, why: `有不给你看的目录在 ${unsure.join("、")} 上，那边没接上、没有回应或者问不清楚，没法确认它们是不是套在这里面。接上它，或者把放在那儿的项目从 Navi 里移走，就能读了` }] : [];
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
