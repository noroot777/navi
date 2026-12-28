// 把盘上的路径写进 claude 的设置（write-confine.ts 里 macOS / Linux 那一份）。目录名里有 `* ? [ ]` 时，权限规则和系统沙箱都按
// 通配写法理解它，两边的写法还不一样；写错了不报错，只是对不上，拒读就漏了。下面都是 2.1.283 上用真 CLI 试出来的。
// 没有精确写法时，拒读往宽里写，放行不写。
import { dirname } from "node:path";
import { realPath, within } from "./agy-scope-gate.js";

/** `Read(…)` / `Edit(…)` 里的路径。gitignore 写法，反斜杠转义；括号和反斜杠在规则的括号里还要再转一层。`?` 转义不了，留着就是任意一个字。 */
export const claudeRulePath = (path: string): string => path.replace(/[\\*[]/g, "\\$&").replace(/[\\()]/g, "\\$&");

/** 能不能照原样放行：`?` 会把只差那一个字的邻居一起放进来。 */
export const claudeRuleExact = (path: string): boolean => !path.includes("?");

const isGlob = (path: string) => /[*?[\]]/.test(path);

/** 名字带通配字符的，给出解开软链接之后的路径（沙箱比的是它）；名字普通的由 claude 自己处理，返回 null。 */
function globPath(path: string): string | null {
  const real = realPath(path);
  return isGlob(real) || isGlob(path) ? real : null;
}

/** 沙箱里反斜杠按字面算，转义只能靠字符组；`]` 单独出现就是它自己。 */
const literal = (path: string) => path.replaceAll("[", "[[]");

/**
 * macOS 上 claude 判断一条拒读要不要给某处放行让路，是把放行里的字符组换成 `x` 当样本，看拒读对不对得上。所以放行里总要有一个字符组：
 * 样本就不会跟真实路径一样，落在它里面的拒读不会误让。包着开口的拒读要连 `x` 一起认，里面的开口才开得了。
 */
const classed = (path: string, also: string) =>
  path.includes("[") ? path.replaceAll("[", `[[${also}]`) : path.replace(/[A-Za-wyz0-9]/, `[$&${also}]`);

/** 从外往里，第一个带通配字符的那一段的上一层。 */
function plainAncestor(path: string): string {
  const parent = dirname(path);
  return isGlob(parent) ? plainAncestor(parent) : parent;
}

/** claude 的 `sandbox.filesystem`。`opens` = 读得到的，`denied` = 不许读的，更具体的说了算。 */
export function claudeSandboxFilesystem(
  { opens, denied }: { opens: readonly string[]; denied: readonly string[] }, platform: NodeJS.Platform,
): { denyRead: string[]; allowRead: string[] } {
  const allow = (path: string, form: (real: string) => string[]) => {
    const real = globPath(path);
    return real === null ? [path] : /[*?]/.test(real) ? [] : form(real);
  };
  const holds = (outer: string, inner: string) => within(realPath(outer), realPath(inner));
  if (platform === "darwin") {
    return {
      denyRead: denied.map((path) => {
        const any = globPath(path)?.replace(/[*?]/g, "?");
        if (any === undefined) return path;
        // 自己落在开口里的不让路：里面再套的开口，名字普通时 claude 也一样不开。
        const yields = opens.some((open) => holds(path, open)) && !opens.some((open) => holds(open, path));
        return yields ? classed(any, "x") : literal(any);
      }),
      // 正则只对得上目录自己，里面的要另写一条。
      allowRead: opens.flatMap((path) => allow(path, (real) => [classed(real, ""), `${classed(real, "")}/**/*`])),
    };
  }
  // Linux 上带通配字符的要先到盘上去找，路上有一个目录读不了就当什么都没找到，拒读整条作废。所以拒读不用通配写法，连着上一层
  // 一起拒；上一层里别的开口照开，把它自己包在里面的那个开口只能收回（读文件的工具不受影响）。
  const globs = denied.map(globPath).filter((path): path is string => path !== null);
  const closed = (open: string) => globs.some((path) => holds(plainAncestor(path), open) && holds(open, path));
  return {
    denyRead: [...new Set([...denied.filter((path) => globPath(path) === null), ...globs.map(plainAncestor)])],
    allowRead: opens.filter((open) => !closed(open)).flatMap((path) => allow(path, (real) => [literal(real)])),
  };
}
