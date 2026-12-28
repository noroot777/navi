// 把盘上的路径写进 codex 的权限配置档（write-confine.ts）。它的文件系统表把带 `* ? [ ]` 的键当通配写法：拒读的要转义，不然对不上；
// 放行的干脆不收，整个起不来。放行改走工作区根目录那张表，那里的路径不按通配理解。0.177.3 上用真 CLI 试出来的。
import { readdirSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { within } from "./agy-scope-gate.js";

/** 权限档里的文件系统表：路径 → 权限；`:workspace_roots` 那一项管的是工作区根目录表里的每一处。 */
export type CodexFilesystem = Record<string, "read" | "write" | "none" | { ".": "read" }>;
/** 整个权限配置档。 */
export type CodexPermissions = { filesystem: CodexFilesystem; workspace_roots?: Record<string, true> };
/** `real` = 上面这些路径的真实位置，起跑前查盘时问好的（disk-survey.ts）；没列的就是它自己。 */
export type CodexScope = { root: string; dirs: readonly string[]; files: readonly string[]; denied: readonly string[]; real: Record<string, string> };
/** 看得见、这一轮却没能开出来的一处，和原因。 */
export type CodexSkipped = { path: string; why: string };
type Plan = { root: string; table: CodexFilesystem; opens: readonly string[]; skipped: CodexSkipped[] };

const isGlob = (path: string) => /[*?[\]]/.test(path);

/** 这一轮给 codex 的范围，三样是同一次看盘得出来的。 */
export interface CodexPlan {
  /**
   * 家目录在 codex 里用哪个写法。它只放行解开软链接之后的位置，所以工作目录、告诉模型的家目录都用真实位置；原来的写法写不了
   * （Linux 上还能读）。
   */
  readonly home: string;
  readonly permissions: CodexPermissions;
  /** 看得见、这一轮却没能开出来的（只有 Linux 会有）。 */
  readonly skipped: readonly CodexSkipped[];
}

/**
 * Linux 上要到盘上看目录，看两次就可能是两个样子：一轮只算这一次，跟着读写范围走（write-confine.ts `planCodex`）。盘断着时看一眼
 * 会一直等，所以那一份在子进程里算（codex-plan-child.ts）。
 */
export function codexPlan(scope: CodexScope, platform: NodeJS.Platform): CodexPlan {
  const { root, table, opens, skipped } = platform === "linux" ? linuxTable(scope) : nestedTable(scope);
  for (const path of opens) if (!isGlob(path)) table[path] = "read";
  const roots = opens.filter(isGlob);
  if (roots.length) table[":workspace_roots"] = { ".": "read" };
  table[root] = "write";
  const permissions = { filesystem: table, ...(roots.length ? { workspace_roots: Object.fromEntries(roots.map((path) => [path, true as const])) } : {}) };
  return { home: root, permissions, skipped };
}

/** 根只读、拒读的 none、开口 read、家目录 write（最具体的路径优先）。给的都得是解开软链接之后的。 */
function nestedTable({ root, dirs, files, denied }: CodexScope): Plan {
  const opens = [...dirs, ...files];
  const table: CodexFilesystem = { ":minimal": "read", "/": "read" };
  const plain = denied.filter((path) => !isGlob(path));
  for (const path of plain) table[path] = "none";
  for (const path of denied.filter(isGlob)) {
    // 通配写法的拒读压过一切，里面的开口也开不了。外面已经整片拒掉的就不必再写。
    if (!opens.some((open) => within(open, path)) && plain.some((outer) => within(outer, path))) continue;
    // 反斜杠在这里也是转义符，没有稳当的字面写法，当成任意一个字。
    const exact = path.replace(/[*?[{}]/g, "[$&]").replaceAll("\\", "?");
    table[exact] = "none";
    table[`${exact}/**`] = "none";
  }
  return { root, table, opens, skipped: [] };
}

/**
 * 整张表最多这么长。codex 每起一条命令，都把它写成 JSON、当成一个参数交给自己的沙箱程序，exec 起跑时还要先当一个参数传一遍；
 * 一个参数到 128 KB，Linux 就不让起进程了。留出来的是它自己要加的几项。
 */
const TABLE_BUDGET = 120_000;
/** 一项在那份 JSON 里占多长：`{"path":{"type":"path","path":"…"},"access":"write"},`。exec 那一遍的写法比它短。 */
const entrySize = (path: string) => Buffer.byteLength(JSON.stringify(path)) + 50;

const FULL = "要一处处列给 codex 的路径太多，这一轮列不下了";
const LOOP = "这个软链接绕回了它外面那层目录，里面的东西直接从那层读";
/** 两边都已经是解开的绝对路径，比字面就够；名单长的时候要比上百万次。 */
const holds = (outer: string, inner: string) => inner === outer || inner.startsWith(outer === "/" ? "/" : `${outer}/`);

/**
 * Linux 上「更具体的说了算」不成立。codex 把这张表翻成 bubblewrap 的挂载：根是 read 就整盘挂上，再把 none 的一处处盖住；盖住之后
 * 只有 write 会重新挂回来，里面的 read 读不到，里面再套一个 none 连挂载点都建不出来，命令一条都起不了。
 *
 * 所以根不写 read：它就从空盘开始，只挂列出来的。用户数据区根本不进沙箱，不用拒。none 只剩一种用法：开口里面、自己里面不再有
 * 开口、名字也普通的，整片盖住。别的（隐藏目录里还有开口；名字带通配字符，codex 要到盘上去找，路上有一个目录读不了就整条命令
 * 失败）盖不了，就不整个开外面那层，把它里面的一项项开，跳过要藏的。根目录自己也是这么展开的。一项项开的那几层，这一轮里新建的
 * 东西要到下一轮才看得见。
 *
 * 每一项都从同一份额度里扣，放不下的不开；看得见却没开出来的，不管为什么，都带着原因记进 `skipped`。
 */
function linuxTable(scope: CodexScope): Plan {
  const realOf = (path: string) => scope.real[path] ?? path;
  const root = realOf(scope.root);
  const reads = new Set([...scope.files, ...scope.dirs].map(realOf));
  /** 要开的，两种写法都算：软链接本身可能放在藏着的目录里。 */
  const wanted = [...new Set([...reads, ...scope.files, ...scope.dirs])];
  const open = new Set([root, ...reads]);
  const denied = new Set(scope.denied.map(realOf).filter((path) => !open.has(path)));
  const hidden = (path: string): boolean => denied.has(path) || (!open.has(path) && dirname(path) !== path && hidden(dirname(path)));
  const holes = [...denied].filter((path) => !hidden(dirname(path)));

  const mounts = new Map<string, string[]>();
  const skipped = new Map<string, string>();
  /** 等项目都放完了再放的。 */
  const later: (() => void)[] = [];
  let left = TABLE_BUDGET - entrySize(root);
  const pay = (paths: readonly string[]): boolean => {
    const cost = paths.reduce((sum, path) => sum + entrySize(path), 0);
    if (cost > left) return false;
    left -= cost;
    return true;
  };
  // 外面那层整个挂上了，里面的就在里头了；再挂一次，碰上软链接反而没有挂载点。
  const shown = (path: string): boolean => mounts.has(path) || (dirname(path) !== path && shown(dirname(path)));
  /** 能整个挂上的：里面要盖的几处。得拆开挂的给 null。 */
  const cover = (path: string, real: string): string[] | null => {
    const inside = holes.filter((hole) => hole !== real && holds(real, hole));
    const shut = inside.map((hole) => join(path, relative(real, hole)));
    return shut.some(isGlob) || inside.some((hole) => wanted.some((one) => holds(hole, one))) ? null : shut;
  };
  /**
   * `path` = 沙箱里露出来的写法，`real` = 盘上的位置；经软链接到的，每种写法各挂一份，里面要盖的也各盖一份。
   * `outer` = 正在拆的这几层的真实位置，`paid` = 自己这一项拆外面那层时已经扣过了。
   */
  const mount = (path: string, real: string, outer: readonly string[] = [], paid = false): void => {
    if (shown(path)) return;
    const shut = cover(path, real);
    if (shut) {
      if (pay(paid ? shut : [path, ...shut])) mounts.set(path, shut); else skipped.set(path, FULL);
      return;
    }
    if (outer.includes(real)) { skipped.set(path, LOOP); return; }
    const names = children(real);
    if (!Array.isArray(names)) { skipped.set(path, `目录列不出来（${names.problem}）`); return; }
    // 光名字就放不下的，不必再到盘上一个个解。
    if (names.length * entrySize(path) > left) { skipped.set(path, FULL); return; }
    const inner: [path: string, real: string][] = [];
    const chain = [...outer, real];
    for (const name of names) {
      const at = join(path, name);
      // 本来就藏着的不去碰：断开的盘多半就在那几处。
      if (denied.has(join(real, name))) continue;
      const target = resolved(join(real, name));
      if (typeof target !== "string") { if (target) skipped.set(at, `软链接解不开（${target.problem}）`); }
      else if (!hidden(target)) inner.push([at, target]);
      // 指到藏着的地方去的软链接：那里面还有看得见的，只露出那几处。各自另有一条能走的路，往后放。
      else if (target !== join(real, name)) for (const one of reads) if (holds(target, one)) later.push(() => mount(join(at, relative(target, one)), one, chain));
    }
    if (!pay(inner.map(([at]) => at))) { skipped.set(path, FULL); return; }
    for (const [at, target] of inner) {
      // 系统目录里还要往深处拆的（临时目录能有上千项），别抢在项目前面把额度用掉。
      if (real === "/" && !cover(at, target)) later.push(() => mount(at, target, chain, true)); else mount(at, target, chain, true);
    }
  };
  // 先放少了就起不来的（附件、git 配置、codex 自己的程序、系统目录），再放整个挂得上的项目，最后才是要拆开的。
  const spellings = (paths: readonly string[]) => paths.flatMap((path) => [...new Set([realOf(path), path])].map((one) => [one, realOf(path)] as const));
  for (const [path, real] of spellings(scope.files)) mount(path, real);
  if (!hidden("/")) mount("/", "/");
  if (scope.root !== root) mount(scope.root, root);
  const dirs = spellings(scope.dirs).sort(([a], [b]) => a.length - b.length);
  const [plain, split] = [dirs.filter((one) => cover(...one)), dirs.filter((one) => !cover(...one))];
  for (const [path, real] of [...plain, ...split]) mount(path, real);
  for (const rest of later) rest();

  const covered = (path: string) => dirname(path) !== path && shown(dirname(path));
  const kept = [...mounts].filter(([path]) => !covered(path));
  const table: CodexFilesystem = { ":minimal": "read" };
  for (const path of kept.flatMap(([, shut]) => shut)) table[path] = "none";
  return { root, table, opens: kept.map(([path]) => path), skipped: [...skipped].filter(([path]) => !shown(path)).map(([path, why]) => ({ path, why })) };
}

type Problem = { problem: string };
const problemOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? String(error);

/** `/proc`、`/dev` codex 自己挂。 */
function children(dir: string): string[] | Problem {
  try { return readdirSync(dir).filter((name) => dir !== "/" || (name !== "proc" && name !== "dev")); } catch (error) { return { problem: problemOf(error) }; }
}

/** 断掉的软链接（指着没有的东西、绕着自己转）本来就谁也读不了，给 null。 */
function resolved(path: string): string | Problem | null {
  try { return realpathSync.native(path); } catch (error) {
    const problem = problemOf(error);
    return ["ENOENT", "ENOTDIR", "ELOOP"].includes(problem) ? null : { problem };
  }
}
