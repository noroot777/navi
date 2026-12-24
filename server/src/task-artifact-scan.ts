import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { kindOf } from "./artifact-kind.js";
import { execFileText as exec } from "./exec.js";
import { machineDirs, skipsDirPath, type MachineDirs } from "./task-artifact-machine.js";
import { withinWindows, type RunWindow } from "./task-artifact-windows.js";

// 生成物面板扫文件系统的那一半：git 看不见的文件（被忽略的，或者工作区根本不是仓库）。哪些目录
// 整棵绕开在 `task-artifact-machine.ts`；这里管按什么顺序扫、预算怎么花。归属不在这里判。

export { kindOf, type ArtifactKind } from "./artifact-kind.js";

/** 最多看这么多条目——目录再深再宽，也不让一次面板刷新拖垮服务端。 */
const MAX_WALK_ENTRIES = 40000;
const MAX_WALK_DEPTH = 8;
/** 排序要逐条问文件属性，这一步在扫描预算之外，自己封个顶。 */
const MAX_RANK_STATS = 4000;
const RANK_STAT_BATCH = 256;

export interface ScanOutcome {
  /** 扫到的候选路径（相对工作区根）。 */
  paths: Set<string>;
  /** 清单可能不全：预算用满、目录读不动、或者深到看不下去。 */
  incomplete: string[];
}

interface Entry { rel: string; dir: boolean }

/** `rel` 跟某个重点目录是同一处、在它底下、或者装着它。 */
const touchesFocus = (rel: string, focus: readonly string[]) =>
  focus.some((dir) => rel === dir || rel.startsWith(`${dir}/`) || dir.startsWith(`${rel}/`));

/**
 * 被忽略的条目，最可能装着这一趟产出的排前面（git 给的是字典序，预算会在前几棵大树上烧光）：
 * 任务自己写过的那几处 → 目录在运行区间里动过的 → 之后动过的 → 之前就没再动的。
 *
 * 目录 mtime 只记直接子项的增删，深一层新建文件不会把它顶上来，所以只用来排序，不用来剪枝。
 */
async function orderedIgnoredEntries(
  rootPath: string,
  windows: readonly RunWindow[],
  focus: readonly string[],
  incomplete: string[],
): Promise<Entry[]> {
  // `--directory`：整个被忽略的目录折成一条，否则 node_modules 一家就是十万条。
  const { stdout } = await exec("git", [
    "--no-optional-locks", "-C", rootPath, "ls-files",
    "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory", "-z",
  ], { maxBuffer: 16 * 1024 * 1024 });
  const entries = stdout.split("\0").filter(Boolean)
    .map((raw): Entry => (raw.endsWith("/") ? { rel: raw.slice(0, -1), dir: true } : { rel: raw, dir: false }))
    .filter(({ rel, dir }) => (dir ? !skipsDirPath(rel) : kindOf(rel) && !skipsDirPath(dirname(rel))));

  // 重点入口不用问文件属性，不占排序额度。
  const focused = entries.filter(({ rel }) => touchesFocus(rel, focus));
  const others = entries.filter(({ rel }) => !touchesFocus(rel, focus));
  if (others.length > MAX_RANK_STATS) {
    incomplete.push(`被忽略的条目太多（${entries.length} 条），只对最前面 ${MAX_RANK_STATS} 条排过序`);
  }
  const latestEnd = windows.length ? Math.max(...windows.map((window) => window.end)) : 0;
  const ranked: { entry: Entry; rank: number; mtime: number }[] = [];
  for (let at = 0; at < Math.min(others.length, MAX_RANK_STATS); at += RANK_STAT_BATCH) {
    ranked.push(...await Promise.all(others.slice(at, Math.min(at + RANK_STAT_BATCH, MAX_RANK_STATS)).map(async (entry) => {
      const mtime = (await stat(join(rootPath, entry.rel)).catch(() => null))?.mtimeMs ?? 0;
      return { entry, mtime, rank: withinWindows(mtime, windows) ? 0 : (mtime > latestEnd ? 1 : 2) };
    })));
  }
  ranked.sort((a, b) => a.rank - b.rank || b.mtime - a.mtime);
  // 没排过序的接在最后，不丢掉。
  return [...focused, ...ranked.map(({ entry }) => entry), ...others.slice(MAX_RANK_STATS)];
}

/** 一次扫描共用的东西：花剩的预算、找到的、走过的，和最后要交代的。 */
interface Walk {
  rootPath: string;
  machine: MachineDirs;
  budget: number;
  found: Set<string>;
  unreadable: number;
  tooDeep: number;
}

/** 走一棵子树，把能看的文件挑出来；`walked` 里的子树已经走过了，跳过。 */
async function walkTree(walk: Walk, relDir: string, walked: ReadonlySet<string>): Promise<void> {
  if (await walk.machine.covers(relDir)) return;
  const queue = [{ rel: relDir, depth: 0 }];
  for (let at = 0; at < queue.length && walk.budget > 0; at += 1) {
    const { rel: dir, depth } = queue[at]!;
    if (depth > MAX_WALK_DEPTH) { walk.tooDeep += 1; continue; }
    const dirents = await readdir(join(walk.rootPath, dir), { withFileTypes: true }).catch(() => null);
    if (!dirents) { walk.unreadable += 1; continue; }
    if (await walk.machine.is(dir, dirents.map((dirent) => dirent.name))) continue;
    for (const dirent of dirents) {
      if (walk.budget-- <= 0) break;
      const rel = dir ? `${dir}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        if (!skipsDirPath(dirent.name) && !walked.has(rel)) queue.push({ rel, depth: depth + 1 });
      } else if (dirent.isFile() && kindOf(dirent.name)) {
        walk.found.add(rel);
      }
    }
  }
}

/**
 * 走 `relDir` 这棵子树，先走它里面任务写过的那几处（最深的最先），再走其余的。
 *
 * 光把入口排到前面不够：入口自己是一整棵大树时，按广度优先走，预算可能在别的子目录上烧光。
 * 嵌套的重点目录也不合并成外层那一个，否则里层又排回一堆无关文件后面。
 */
async function walkFocusFirst(walk: Walk, relDir: string, focus: readonly string[]): Promise<void> {
  const walked = new Set<string>();
  const depth = (dir: string) => dir.split("/").length;
  const inside = [...new Set(focus)]
    .filter((dir) => (!relDir || dir === relDir || dir.startsWith(`${relDir}/`)) && !skipsDirPath(dir))
    .sort((a, b) => depth(b) - depth(a));
  for (const dir of inside) {
    // 写过之后又被删掉的，不算「读不动」。
    if (!(await stat(join(walk.rootPath, dir)).then((info) => info.isDirectory(), () => false))) continue;
    await walkTree(walk, dir, walked);
    walked.add(dir);
  }
  if (!walked.has(relDir)) await walkTree(walk, relDir, walked);
}

/**
 * 扫出 git 看不见的那些候选。`windows` 和 `focus`（任务写过的目录）都只管先扫哪儿：命令可能把东西
 * 写到项目里别的地方，收窄范围就漏了；归不归这个任务由调用方判。
 */
export async function scanIgnoredArtifacts(
  rootPath: string,
  gitRepo: boolean,
  windows: readonly RunWindow[],
  focus: readonly string[] = [],
): Promise<ScanOutcome> {
  const incomplete: string[] = [];
  const walk: Walk = {
    rootPath, machine: machineDirs(rootPath), budget: MAX_WALK_ENTRIES, found: new Set(), unreadable: 0, tooDeep: 0,
  };
  // 不是 git 仓库：没有任何 git 线索，整棵树都得自己走。
  const entries = gitRepo ? await orderedIgnoredEntries(rootPath, windows, focus, incomplete) : [{ rel: "", dir: true }];
  for (const { rel, dir } of entries) {
    if (walk.budget <= 0) break;
    if (dir) {
      await walkFocusFirst(walk, rel, focus);
      continue;
    }
    walk.budget -= 1;
    if (!(await walk.machine.covers(dirname(rel)))) walk.found.add(rel);
  }
  if (walk.unreadable) incomplete.push(`有 ${walk.unreadable} 个目录读不动（权限或刚被删），里面的东西没数进来`);
  if (walk.tooDeep) incomplete.push(`有 ${walk.tooDeep} 枝目录超过 ${MAX_WALK_DEPTH} 层，更深的没往下看`);
  if (walk.budget <= 0) incomplete.push("工作目录太大，git 没记录的文件只扫了一部分（最近改动的优先）");
  return { paths: walk.found, incomplete };
}
