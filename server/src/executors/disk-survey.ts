// 起跑前要到盘上问的几件事：每个路径的真实位置、看得见的项目里套着哪些换了写法登记的隐藏目录。
//
// 路径可能在网络上，问一次要多久没有上限（关着的主机要等 21 秒，连得上却不答的更久），所以**一次都不在 Navi 自己的进程里
// 问**：主线程一等整个 Navi 就停，放进 node 的异步文件调用也会把那几个文件线程占光。全交给一个子进程（disk-survey-child.ts），
// 到点就杀。
//
// 一个项目要开放，得跟**每一个**隐藏目录的关系都有准话：套在里面的单独拒掉，不在里面的要有凭据（file-identity.ts
// `tailsInside`）。差一个说不准（主机不通、盘没接上、到点了，或者两头都在网络上、本来就核不出来），这一轮就不给读，并告诉
// Bot 为什么。
//
// macOS / Linux 上一个目录只有一个真实路径，解开软链接就能比（link-survey-child.ts、readLinks），用不着认编号。问不出来的处理一样。
import { spawn } from "node:child_process";
import { selfEntry } from "./self-entry.js";

const WAIT_MS = 4000;
const THREADS = 128;

export interface SurveyInput { opens: string[]; hidden: string[]; others: string[] }

/** 子进程一行一条，谁先问出来谁先说。 */
export type SurveyLine =
  /** 这个路径的真实位置（问不出来是 null）；`there` = 确实在盘上，`numbered` = 文件系统给了编号，`edge` 见 DiskSurvey。 */
  | { path: string; real: string | null; there: boolean; numbered: boolean; dir?: boolean; edge?: string }
  /**
   * `hidden` 在不在 `open` 里：在的话给出它在里面的那一段，确认不在是空的，两头都答了还是说不准是 null。
   * `inside` = 那几段在项目真实位置里的 `edge`，项目在本机的盘上才有。
   */
  | { open: string; hidden: string; tails: string[] | null; inside?: string[] };

export interface DiskSurvey {
  /** 路径 → 真实位置。没问出来的不在里面。 */
  real: Record<string, string>;
  /** 换成开口的写法之后的隐藏目录。 */
  alsoHidden: string[];
  /** 这一轮读不了的开口和原因。 */
  shut: { path: string; why: string }[];
  /** 确实在盘上的（只记开口和另外问的，不记隐藏目录）。 */
  kind: Record<string, "dir" | "file">;
  /** 隐藏目录 → 系统沙箱的拒读写在哪一层：在盘上的就是真实位置，不在的往上收到第一级不存在的那层。核清了的才有。 */
  edge: Record<string, string>;
  /** 套在本机项目里的隐藏目录，同样收好了层。 */
  inside: string[];
  /** macOS / Linux：开口、家目录 → 路上经过的软链接。只放行真实位置的话，从登记的写法走过去会断在它们身上。 */
  links: Record<string, string[]>;
  /** macOS / Linux：问不出来的。执行器自己去碰一样会卡住，能不写给它的就不写。 */
  stuck: string[];
}

/** 网络路径是 `//主机`，盘符是 `z:`。 */
const siteOf = (path: string) => /^(\/\/[^/]+|[a-z]:)/i.exec(path)?.[0].toLowerCase() ?? path;

/** `silent` = 没答的那些是为什么。 */
export function readSurvey(input: SurveyInput, lines: readonly SurveyLine[], silent: string): DiskSurvey {
  const real: Record<string, string> = {};
  const answered = new Map<string, { there: boolean; known: boolean }>();
  /** 有准话的，和问全了也说不准的。都没有的是没答上来。 */
  const settled = new Set<string>();
  const unknowable = new Set<string>();
  const alsoHidden = new Set<string>();
  const kind: DiskSurvey["kind"] = {};
  const edge: DiskSurvey["edge"] = {};
  const inside = new Set<string>();
  const pair = (open: string, hidden: string) => `${open}\n${hidden}`;
  for (const line of lines) if ("path" in line) {
    if (line.real !== null) real[line.path] = line.real;
    if (line.dir !== undefined && line.there) kind[line.path] = line.dir ? "dir" : "file";
    if (line.edge !== undefined) edge[line.path] = line.edge;
    answered.set(line.path, { there: line.there, known: line.numbered && line.real !== null });
  }
  for (const line of lines) if ("open" in line) {
    (line.tails ? settled : unknowable).add(pair(line.open, line.hidden));
    for (const tail of line.tails ?? []) for (const open of [line.open, real[line.open] ?? line.open]) alsoHidden.add(open + tail);
    for (const one of line.inside ?? []) inside.add(one);
  }
  const shut = input.opens.flatMap((open) => {
    const answer = answered.get(open);
    if (!answer) return [{ path: open, why: silent }];
    if (!answer.there) return [{ path: open, why: "打不开，可能不在了或者连不上" }];
    if (!answer.known) return [{ path: open, why: "那边的文件系统说不清它的真实位置或者编号，没法确认里面哪些不该看" }];
    // 只说在哪个盘、哪台主机上：是什么项目不该让 Bot 知道。
    const sites = (wanted: (key: string) => boolean) => [...new Set(input.hidden.filter((hidden) => wanted(pair(open, hidden))).map(siteOf))].join("、");
    const silentSites = sites((key) => !settled.has(key) && !unknowable.has(key));
    if (silentSites) return [{ path: open, why: `有不给你看的目录在 ${silentSites} 上，那边没接上、没有回应或者问不清楚，没法确认它们是不是套在这里面。接上它，或者把放在那儿的项目从 Navi 里移走，就能读了` }];
    const murky = sites((key) => unknowable.has(key));
    if (!murky) return [];
    return [{ path: open, why: real[open]!.startsWith("//")
      ? `它在网络上，而有不给你看的目录也在网络上（${murky}）。网络上的目录能换着名字互相套着，从这台电脑上核不出来。让你也看得见那些项目，或者把它们从 Navi 里移走，就能读了`
      : `有不给你看的目录登记在 ${murky} 上，那是这台电脑自己开的共享，核不出它是不是套在这里面。把那个项目改成用本机路径登记，就能读了` }];
  });
  return { real, alsoHidden: [...alsoHidden], shut, kind, edge, inside: [...inside], links: {}, stuck: [] };
}

export async function surveyDisk(input: SurveyInput, waitMs = WAIT_MS): Promise<DiskSurvey> {
  const { lines, silent } = await askChild<SurveyLine>("disk-survey-child", input, waitMs);
  return readSurvey(input, lines, silent);
}

/** 问不出来的 real 是 null；还不存在的没有 dir；links 见 DiskSurvey。 */
export type LinkLine = { path: string; real: string | null; links: string[]; dir?: boolean };

/** macOS / Linux 那一份。`real` 里问过的都有一条，问不出来的就是它自己：用的人不必、也不许再去碰盘。 */
export async function surveyLinks(input: SurveyInput, waitMs = WAIT_MS): Promise<DiskSurvey> {
  const paths = [...new Set([...input.opens, ...input.others, ...input.hidden])];
  const { lines, silent } = await askChild<LinkLine>("link-survey-child", paths, waitMs);
  return readLinks(input, lines, silent);
}

/** 在哪一带：只给开头两级，不把看不见的项目叫什么告诉 Bot。 */
const areaOf = (path: string) => path.split("/").slice(0, Math.max(2, Math.min(3, path.split("/").length - 1))).join("/");

export function readLinks({ opens, hidden, others }: SurveyInput, lines: readonly LinkLine[], silent: string): DiskSurvey {
  const answers = new Map(lines.map((line) => [line.path, line]));
  const found = (path: string) => answers.get(path)?.real ?? null;
  const real: DiskSurvey["real"] = {};
  const kind: DiskSurvey["kind"] = {};
  for (const path of [...opens, ...hidden, ...others]) {
    const at = found(path) ?? path;
    real[path] = real[at] = at;
    const dir = answers.get(path)?.dir;
    if (dir !== undefined) kind[path] = kind[at] = dir ? "dir" : "file";
  }
  // 换成开口登记的写法：开口是软链接时，从那边走进来的也得认得出。
  const places = new Set(opens.map((open) => real[open]!));
  const alsoHidden = new Set<string>();
  for (const at of new Set(hidden.map((path) => real[path]!))) if (!places.has(at)) for (const open of opens) {
    if (open === real[open] || !at.startsWith(`${real[open]}/`)) continue;
    const spelled = open + at.slice(real[open]!.length);
    alsoHidden.add(spelled);
    real[spelled] = at;
  }
  const stuck = [...opens, ...hidden, ...others].filter((path) => found(path) === null);
  const lost = [...new Set(hidden.filter((path) => stuck.includes(path)).map(areaOf))].join("、");
  const shut = opens.flatMap((open) => {
    if (!answers.has(open)) return [{ path: open, why: silent }];
    if (found(open) === null) return [{ path: open, why: "打不开，可能没有权限或者连不上" }];
    return lost ? [{ path: open, why: `有不给你看的目录在 ${lost} 下面，那边没有回应或者没有权限，没法确认它们是不是套在这里面。接上它，或者把放在那儿的项目从 Navi 里移走，就能读了` }] : [];
  });
  const links = Object.fromEntries([...opens, ...others].map((path) => [path, answers.get(path)?.links ?? []]));
  return { real, alsoHidden: [...alsoHidden], shut, kind, edge: {}, inside: [], links, stuck };
}

/** 起同目录下的一个子进程，收它一行一行的答复；到点就杀，`silent` = 没答的那些是为什么。 */
export async function askChild<Line>(name: string, input: unknown, waitMs: number): Promise<{ lines: Line[]; silent: string }> {
  const lines: Line[] = [];
  let silent = "没能查看它在盘上的情况";
  await new Promise<void>((done) => {
    const [command, ...args] = selfEntry(import.meta.url, name);
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: { ...process.env, UV_THREADPOOL_SIZE: String(THREADS) } });
    // 卡在系统调用里的进程杀了也未必马上走，不等它。
    const end = () => { clearTimeout(timer); child.kill("SIGKILL"); child.stdout.destroy(); child.unref(); done(); };
    const timer = setTimeout(() => { silent = `等了 ${waitMs / 1000} 秒没有回应`; end(); }, waitMs);
    let rest = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      const parts = (rest + chunk).split("\n");
      rest = parts.pop() ?? "";
      for (const part of parts) lines.push(JSON.parse(part) as Line);
    });
    child.on("error", end).on("close", end);
    child.stdin.on("error", () => { /* 没起来，error / close 会收尾 */ }).end(JSON.stringify(input));
  });
  return { lines, silent };
}
