// 把盘上的路径写进 codex 的权限配置档（write-confine.ts）。它的文件系统表把带 `* ? [ ]` 的键当通配写法：拒读的要转义，不然对不上；
// 放行的干脆不收，整个起不来。放行改走工作区根目录那张表，那里的路径不按通配理解。0.177.3 上用真 CLI 试出来的。
import { readdirSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { realPath, within } from "./agy-scope-gate.js";

/** 权限档里的文件系统表：路径 → 权限；`:workspace_roots` 那一项管的是工作区根目录表里的每一处。 */
export type CodexFilesystem = Record<string, "read" | "write" | "none" | { ".": "read" }>;
/** 整个权限配置档。 */
export type CodexPermissions = { filesystem: CodexFilesystem; workspace_roots?: Record<string, true> };
type Scope = { root: string; opens: readonly string[]; denied: readonly string[] };

const isGlob = (path: string) => /[*?[\]]/.test(path);

export function codexPermissions(scope: Scope, platform: NodeJS.Platform): CodexPermissions {
  const { table, opens } = platform === "linux" ? linuxTable(scope) : nestedTable(scope);
  for (const path of opens) if (!isGlob(path)) table[path] = "read";
  const roots = opens.filter(isGlob);
  if (roots.length) table[":workspace_roots"] = { ".": "read" };
  table[scope.root] = "write";
  return { filesystem: table, ...(roots.length ? { workspace_roots: Object.fromEntries(roots.map((path) => [path, true as const])) } : {}) };
}

/** 根只读、拒读的 none、开口 read、家目录 write（最具体的路径优先）。 */
function nestedTable({ opens, denied }: Scope): { table: CodexFilesystem; opens: readonly string[] } {
  const holds = (outer: string, inner: string) => within(realPath(outer), realPath(inner));
  const table: CodexFilesystem = { ":minimal": "read", "/": "read" };
  const plain = denied.filter((path) => !isGlob(path));
  for (const path of plain) table[path] = "none";
  for (const path of denied.filter(isGlob)) {
    // 通配写法的拒读压过一切，里面的开口也开不了。外面已经整片拒掉的就不必再写。
    if (!opens.some((open) => holds(open, path)) && plain.some((outer) => holds(outer, path))) continue;
    // 反斜杠在这里也是转义符，没有稳当的字面写法，当成任意一个字。
    const exact = realPath(path).replace(/[*?[{}]/g, "[$&]").replaceAll("\\", "?");
    table[exact] = "none";
    table[`${exact}/**`] = "none";
  }
  return { table, opens };
}

/** 整张表写进参数里最多这么长：一个参数超过 128 KB，Linux 就不让起进程了。 */
const TABLE_BUDGET = 100_000;
/** 一项占多长：除了路径，codex 往下传时每项还要带几十个字。 */
const entrySize = (path: string) => Buffer.byteLength(path) + 80;
const tableSize = (paths: readonly string[]) => paths.reduce((sum, path) => sum + entrySize(path), 0);

/**
 * Linux 上「更具体的说了算」不成立。codex 把这张表翻成 bubblewrap 的挂载：根是 read 就整盘挂上，再把 none 的一处处盖住；盖住之后
 * 只有 write 会重新挂回来，里面的 read 读不到，里面再套一个 none 连挂载点都建不出来，命令一条都起不了。
 *
 * 所以根不写 read：它就从空盘开始，只挂列出来的。用户数据区根本不进沙箱，不用拒。none 只剩一种用法：开口里面、自己里面不再有
 * 开口、名字也普通的，整片盖住。别的（隐藏目录里还有开口；名字带通配字符，codex 要到盘上去找，路上有一个目录读不了就整条命令
 * 失败）盖不了，就不整个开外面那层，把它里面的一项项开，跳过要藏的。根目录自己也是这么展开的。一项项开的那几层，这一轮里新建的
 * 东西要到下一轮才看得见；项太多写不下的不开，记在 `skipped` 里。
 */
function linuxTable(scope: Scope): { table: CodexFilesystem; opens: string[]; skipped: string[] } {
  const reads = new Set(scope.opens.map(realPath));
  const open = new Set([realPath(scope.root), ...reads]);
  const denied = new Set(scope.denied.map(realPath).filter((path) => !open.has(path)));
  const hidden = (path: string): boolean => denied.has(path) || (!open.has(path) && dirname(path) !== path && hidden(dirname(path)));
  const holes = [...denied].filter((path) => !hidden(dirname(path)));

  const mounts = new Map<string, string[]>();
  const skipped: string[] = [];
  let budget = TABLE_BUDGET - tableSize([...scope.opens, ...holes]);
  /** `path` = 沙箱里露出来的写法，`real` = 盘上的位置；经软链接登记的，两种写法各挂一份，里面要盖的也各盖一份。 */
  const mount = (path: string, real: string, link = false): void => {
    const inside = holes.filter((hole) => hole !== real && within(real, hole));
    const shut = inside.map((hole) => join(path, relative(real, hole)));
    if (!shut.some(isGlob) && !inside.some((hole) => [...reads].some((one) => within(hole, one)))) { mounts.set(path, shut); return; }
    // 软链接可能绕成圈，不往里展开。
    if (link) return;
    const names = children(real);
    const cost = tableSize(names.map((name) => join(path, name)));
    if (cost > budget) { skipped.push(path); return; }
    budget -= cost;
    for (const name of names) {
      const child = join(real, name);
      const target = resolved(child);
      if (target && !hidden(target)) mount(join(path, name), target, target !== child);
    }
  };
  if (!hidden("/")) mount("/", "/");
  for (const path of scope.opens) for (const one of new Set([path, realPath(path)])) mount(one, realPath(path));

  // 外面那层整个挂上了，里面的就在里头了；再挂一次，碰上软链接反而没有挂载点。
  const covered = (path: string): boolean => dirname(path) !== path && (mounts.has(dirname(path)) || covered(dirname(path)));
  const kept = [...mounts].filter(([path]) => !covered(path));
  const table: CodexFilesystem = { ":minimal": "read" };
  for (const path of kept.flatMap(([, shut]) => shut)) table[path] = "none";
  return { table, opens: kept.map(([path]) => path), skipped };
}

/** 看得见、这一轮却没能开出来的（只有 Linux 会有）。 */
export function codexSkipped(scope: Scope, platform: NodeJS.Platform): { path: string; why: string }[] {
  if (platform !== "linux") return [];
  const { skipped } = linuxTable(scope);
  return scope.opens.filter((open) => skipped.some((path) => within(open, path)))
    .map((path) => ({ path, why: "里面套着看不见的目录，要避开它就得把同一层的一项项列给 codex，项太多，列不下" }));
}

/** 读不了就当里面什么都没有：不开。`/proc`、`/dev` codex 自己挂。 */
function children(dir: string): string[] {
  try { return readdirSync(dir).filter((name) => dir !== "/" || (name !== "proc" && name !== "dev")); } catch { return []; }
}

function resolved(path: string): string | null {
  try { return realpathSync.native(path); } catch { return null; }
}
