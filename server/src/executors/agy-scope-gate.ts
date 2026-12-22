// agy 只读回合里，每次调工具之前那道钩子的判定（起跑参数与规则在 agy-confine.ts，进程入口在 agy-scope-hook.ts）。
//
// **它不是边界，边界是权限规则和 agy 自己的沙箱**。agy 在 `-p` 下碰到「要问人」的操作会当场结束整轮，一个字都不回
// （1.6.2 实测，ACP 模式也一样）；钩子抢在前面说「不行」，模型就能收到原因、换个办法接着答。所以这里只有两种结论：
// 拒，或者不表态 —— 从不替 agy 放行；而且钩子起不来时 agy 按「没说话」处理，落回权限规则。
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface AgyScope {
  /** 唯一可写的目录。 */
  root: string;
  /** 读得到的目录和文件。 */
  open: string[];
  /** 落在上面几处之内、仍然不许读的。 */
  denied: string[];
  /** 家目录里归 Navi 管、不许改的那几项（agy 会从那里加载钩子和 MCP）。 */
  locked: string[];
  /** 放不放行 navi 自己的 MCP。 */
  navi: boolean;
}

export interface AgyToolCall { name?: string; args?: Record<string, unknown> }

const OUTSIDE = "你对项目只读，只能写自己的家目录，只能读家目录和看得见的项目。要改项目里的东西，用 navi 的 dispatch_task 派一条任务。";
/** 要人批准、`-p` 下没人批的工具。没列到的不表态，由 agy 自己的规则定。 */
const NEEDS_HUMAN = /^(browser_|open_browser|execute_browser|capture_browser|click_browser|read_browser|list_browser|read_url|ask_permission|ask_custom_permission|ask_question|run_workflow|notebook_)/;

export const within = (root: string, path: string): boolean => {
  const rest = relative(root, path);
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
};

/** 解开软链接；要新建的文件还不存在，就解到存在的那一层父目录。 */
export function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

/** 不许就给原因，不表态给 null。 */
export function agyToolRefusal(scope: AgyScope, call: AgyToolCall, cwd: string): string | null {
  const name = call.name ?? "";
  const args = call.args ?? {};
  if (name === "run_command") {
    return args.BypassSandbox ? `命令只能在沙箱里跑，不能申请跳出沙箱。${OUTSIDE}` : null;
  }
  if (name === "read_file" || name === "write_file" || name === "edit_file") {
    if (typeof args.Path !== "string" || !args.Path) return null;
    const path = realPath(resolve(cwd || scope.root, args.Path));
    const inside = (roots: readonly string[]) => roots.some((root) => within(realPath(root), path));
    const allowed = name === "read_file"
      ? inside([scope.root, ...scope.open]) && !inside(scope.denied)
      : inside([scope.root]) && !inside([...scope.locked, ...scope.denied]);
    return allowed ? null : `${args.Path} 不在允许的范围里。${OUTSIDE}`;
  }
  const server = name === "call_mcp_tool" || name === "list_resources" || name === "read_resource"
    ? String(args.ServerName ?? "") : name.startsWith("mcp_") ? name.slice("mcp_".length) : null;
  if (server !== null) {
    if (scope.navi && (server === "navi" || (name.startsWith("mcp_") && server.startsWith("navi_")))) return null;
    return scope.navi ? "这里只能用 navi 的 MCP 工具。" : "这一次只写文字，不能调工具。";
  }
  return NEEDS_HUMAN.test(name) ? `${name} 要人当场批准，这里没人能批，换个办法。` : null;
}
