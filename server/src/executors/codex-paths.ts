// 把盘上的路径写进 codex 的权限配置档（write-confine.ts）。它的文件系统表把带 `* ? [ ]` 的键当通配写法：拒读的要转义，不然对不上；
// 放行的干脆不收，整个起不来。放行改走工作区根目录那张表，那里的路径不按通配理解。0.177.3 上用真 CLI 试出来的。
import { realPath, within } from "./agy-scope-gate.js";

/** 权限档里的文件系统表：路径 → 权限；`:workspace_roots` 那一项管的是工作区根目录表里的每一处。 */
export type CodexFilesystem = Record<string, "read" | "write" | "none" | { ".": "read" }>;

const isGlob = (path: string) => /[*?[\]]/.test(path);

/** 要放行、又进不了文件系统表的那几处。 */
export const codexWorkspaceRoots = (opens: readonly string[]): string[] => opens.filter(isGlob);

/** 根只读、拒读的 none、开口 read、家目录 write（最具体的路径优先）。 */
export function codexFilesystem({ root, opens, denied }: { root: string; opens: readonly string[]; denied: readonly string[] }): CodexFilesystem {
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
  for (const path of opens) if (!isGlob(path)) table[path] = "read";
  if (codexWorkspaceRoots(opens).length) table[":workspace_roots"] = { ".": "read" };
  table[root] = "write";
  return table;
}
