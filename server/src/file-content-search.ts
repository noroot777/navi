// 文件面板里「搜内容」那一半：给一个根目录和一段字，回哪些文件的哪几行写着它。
//
// 交给 `git grep` 而不是自己读文件：几千个文件的内容扫一遍是实打实的 CPU，放在服务端主
// 线程上会卡住正在推送的会话；git 另起进程、多线程，这个仓库几十毫秒就扫完，而 git 本来就是
// navi 的必备依赖。非 git 目录走同一条命令的 `--no-index`。
//
// git 仓库要问两遍，缺一不可（2026-12-23 实测 git 2.56）：
//   • 不带 `--untracked` 只搜已跟踪的，新写还没 add 的文件搜不到；
//   • 带上 `--untracked` 会搜到新文件，却按 .gitignore 把**已跟踪但名字被忽略**的跳过。
// 文件树两种都列，搜索就得两种都搜到。
import { spawn } from "node:child_process";
import { SKIP_DIRS, splitPath } from "./file-search.js";

/** 命中的一行。`text` 去掉了缩进，长行只留命中附近那一段。 */
export interface ContentMatch {
  line: number;
  text: string;
}

export interface ContentFileHit {
  path: string;
  name: string;
  dir: string;
  matches: ContentMatch[];
}

export interface ContentSearchResult {
  files: ContentFileHit[];
  /** 没列全：命中太多，或者没在时限内扫完。 */
  truncated: boolean;
}

const MAX_MATCHES = 300;
const MAX_MATCHES_PER_FILE = 30;
const BUDGET_MS = 10_000;
/** 一行最多攒这么长（压成一行的构建产物）；再长就当没扫完，不把它整个读进内存。 */
const MAX_LINE_CHARS = 8 * 1024 * 1024;
/** 命中前面留多少字、整段最多多长：面板只有三百来像素宽，命中处得在看得见的地方。 */
const LEAD_CHARS = 12;
const SNIPPET_CHARS = 200;

function snippetOf(line: string, needle: RegExp): string {
  const text = line.trim();
  const at = Math.max(0, text.search(needle));
  if (at <= LEAD_CHARS) return text.slice(0, SNIPPET_CHARS);
  // 从词的开头截，别留半个单词；这一段里没有空白（中文、压缩过的代码）就照字数截。
  const start = at - LEAD_CHARS + text.slice(at - LEAD_CHARS, at).search(/\s/) + 1;
  return `…${text.slice(start, start + SNIPPET_CHARS).trimStart()}`;
}

type Found = Map<string, ContentMatch[]>;

/** 跑一条 git grep，边出边收；够数、到点或对方走了就杀掉。 */
function grep(root: string, flags: string[], query: string, signal: AbortSignal): Promise<{ found: Found; truncated: boolean }> {
  return new Promise((done, fail) => {
    const found: Found = new Map();
    // 在原文上找而不是先转小写：有的字转完长度会变，下标就错位了。
    const needle = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    let truncated = false;
    let total = 0;
    let rest = "";
    let stderr = "";
    const child = spawn("git", [
      // 用户自己的 grep 配置会改输出格式，这里要的是固定的那一种。
      "-c", "grep.fullName=false", "-c", "grep.column=false",
      "-C", root, "grep", ...flags,
      "-z", "-n", "-I", "-i", "-F", "--no-color", "--no-textconv", "-e", query,
      "--", ".", ...[...SKIP_DIRS].map((name) => `:(exclude,glob)**/${name}/**`),
    ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const stop = () => {
      truncated = true;
      child.kill();
    };
    const timer = setTimeout(stop, BUDGET_MS);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();

    const take = (row: string) => {
      // `路径 \0 行号 \0 正文`
      const pathEnd = row.indexOf("\0");
      const lineEnd = row.indexOf("\0", pathEnd + 1);
      if (pathEnd < 0 || lineEnd < 0) return;
      const path = row.slice(0, pathEnd);
      const matches = found.get(path) ?? [];
      if (matches.length >= MAX_MATCHES_PER_FILE) {
        truncated = true;
        return;
      }
      matches.push({ line: Number(row.slice(pathEnd + 1, lineEnd)), text: snippetOf(row.slice(lineEnd + 1), needle) });
      found.set(path, matches);
      total += 1;
      if (total >= MAX_MATCHES) stop();
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (total >= MAX_MATCHES) return;
      const rows = (rest + chunk).split("\n");
      rest = rows.pop()!;
      for (const row of rows) {
        if (total >= MAX_MATCHES) return;
        take(row);
      }
      if (rest.length > MAX_LINE_CHARS) stop();
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { if (stderr.length < 2_000) stderr += chunk; });
    const settle = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    };
    child.once("error", (error) => {
      settle();
      fail(error);
    });
    child.once("close", (code) => {
      settle();
      // 1 = 没有命中；更大才是真出错。被我们自己杀掉的不算。
      if (code !== null && code > 1 && !truncated && !found.size) {
        fail(new Error(stderr.trim() || `git grep 退出码 ${code}`));
        return;
      }
      done({ found, truncated });
    });
  });
}

export async function searchFileContents(
  root: string,
  options: { gitRepo: boolean; query: string; includeIgnored?: boolean; signal?: AbortSignal },
): Promise<ContentSearchResult> {
  const query = options.query.trim();
  if (!query) return { files: [], truncated: false };
  const signal = options.signal ?? new AbortController().signal;
  const runs = options.gitRepo
    ? [[], ["--untracked", options.includeIgnored ? "--no-exclude-standard" : "--exclude-standard"]]
    : [["--no-index"]];
  const results = await Promise.all(runs.map((flags) => grep(root, flags, query, signal)));

  // 两遍里都有的文件只留一份，取列得多的那份（另一份可能是中途被截的）。
  const merged: Found = new Map();
  for (const { found } of results) {
    for (const [path, matches] of found) {
      if (matches.length > (merged.get(path)?.length ?? 0)) merged.set(path, matches);
    }
  }
  const files: ContentFileHit[] = [];
  let total = 0;
  let truncated = results.some((result) => result.truncated);
  for (const path of [...merged.keys()].sort((a, b) => a.localeCompare(b))) {
    if (total >= MAX_MATCHES) {
      truncated = true;
      break;
    }
    const matches = merged.get(path)!.slice(0, MAX_MATCHES - total);
    total += matches.length;
    files.push({ path, ...splitPath(path), matches });
  }
  return { files, truncated };
}
