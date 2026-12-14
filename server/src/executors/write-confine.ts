// 「这一回合只许写一个目录」：Bot 的对话回合（docs/bots.md §1：对项目只读，只能写自己的家目录）。
//
// 只读由**执行器自己的沙箱**强制，不靠提示词：
//  · claude：权限模式从 bypass 换成 acceptEdits（只自动放行工作目录里的编辑，别处的编辑在 -p 下没人批 = 拒），
//    Bash 进 Claude Code 自带的沙箱（写只限工作目录、网络默认不通），关掉「出沙箱重跑」那个口子；所有项目目录
//    再显式拒写一遍 —— deny 压过用户自己配的 allow，用户 settings 里一条宽泛的 `Edit` 放行也开不了口子。
//    沙箱起不来的平台上 Bash 不在自动放行之列，同样拒（失败即关闭）。
//  · codex：`--sandbox workspace-write`（exec）/ `workspaceWrite`（app-server 的线程与回合），可写根只有
//    工作目录，网络关；审批策略 never = 沙箱拒了就是拒了，不会升级成越权重跑。workspace-write 默认还把
//    /tmp 和 $TMPDIR 算成可写（codex 0.177 实测：/tmp 底下的项目照样被写了），两个都显式关掉。
// 两边都把执行器 profile 里能把沙箱改回去的参数摘掉（同计划回合的 planSafeExtraArgs）。
//
// 读不设限：Bot 要读可见项目的文件、日志回答问题。Navi 自己的 MCP 服务不在沙箱里（由 CLI 直接拉起），
// 它走回合凭证，项目可见性由服务端按 Bot 的设置裁（auth/visibility.ts）。
import { expandHome } from "../git.js";
import { planSafeExtraArgs } from "./claude-plan-gate.js";

export interface WriteConfinement {
  /** 唯一可写的目录（Bot 的家目录，也是这一回合的 cwd）。 */
  writeRoot: string;
  /** 再显式拒写一遍的目录（全部项目的仓库路径）。 */
  protectedPaths: string[];
}

/** claude：替换 `--dangerously-skip-permissions`。 */
export const CLAUDE_CONFINED_ARGS = ["--permission-mode", "acceptEdits"] as const;

// acceptEdits 下仍要问一句的工具里，只读、不写本机文件的这些放行（-p 下没人回答，不放行就等于不能用）。
// `mcp__navi` = Navi 自己的全部工具（服务端按回合凭证再裁一遍）。
const CLAUDE_ALLOWED = ["mcp__navi", "Read", "Glob", "Grep", "LS", "WebFetch", "WebSearch", "TodoWrite", "Task"];

/** claude 的 `--settings` 片段。调用方把它压在别的设置**之后**合并（同名键以这里为准）。 */
export function claudeConfinedSettings(confine: WriteConfinement): Record<string, unknown> {
  // 跟家目录有包含关系的（项目建在家目录里、或者项目就是 ~ 这种大目录）不进拒写名单：deny 压过一切，
  // 列进去家目录也写不成了。那几个仍由 acceptEdits 那一层挡着。
  const deny = [...new Set(confine.protectedPaths.map(expandHome).filter(Boolean))]
    .filter((path) => !isWithin(confine.writeRoot, path) && !isWithin(path, confine.writeRoot))
    .map((path) => `Edit(/${path.replace(/\\/g, "/").replace(/\/+$/, "")}/**)`);
  return {
    permissions: { defaultMode: "acceptEdits", allow: CLAUDE_ALLOWED, deny },
    sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false },
  };
}

// 能把写权限放宽的参数：权限模式那几个（planSafeExtraArgs 已管），加上换掉整份 --settings 的、
// 多给一个工作目录的。带值的连值一起摘。
const CLAUDE_WIDENING = ["--settings", "--add-dir", "--setting-sources"];

/** claude：profile / 单次额外参数里能把沙箱改回去的摘掉。 */
export function claudeConfinedExtraArgs(args: readonly string[]): string[] {
  return dropOptions(planSafeExtraArgs(args), CLAUDE_WIDENING, []);
}

const CODEX_WIDENING_SWITCHES = ["--dangerously-bypass-approvals-and-sandbox", "--yolo", "--full-auto"];
// `--profile` 换一整套配置（里面可以写 sandbox_mode = "danger-full-access"）。
const CODEX_WIDENING_OPTIONS = ["--sandbox", "-s", "--ask-for-approval", "-a", "--add-dir", "--profile", "-p"];
// `-c 键=值` 里能放宽的键：沙箱、审批、权限三类（含 profiles.<名>.sandbox_mode 这种嵌套写法），加上换 profile。
const codexWideningKey = (key: string) => /sandbox|approval|permission/i.test(key) || key === "profile";

/** codex exec：替换 `--dangerously-bypass-approvals-and-sandbox`。 */
export function codexConfinedExecArgs(): string[] {
  return [
    "--sandbox", "workspace-write", "-c", 'approval_policy="never"',
    "-c", "sandbox_workspace_write.network_access=false",
    "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
    "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
  ];
}

/** codex：额外参数里能把沙箱改回去的摘掉（含 `-c sandbox_mode=…` 一类配置覆盖）。 */
export function codexConfinedExtraArgs(args: readonly string[]): string[] {
  const kept = dropOptions(args, CODEX_WIDENING_OPTIONS, CODEX_WIDENING_SWITCHES);
  const out: string[] = [];
  for (let i = 0; i < kept.length; i++) {
    const arg = kept[i];
    const inline = arg.startsWith("--config=") || arg.startsWith("-c=");
    const value = inline ? arg.slice(arg.indexOf("=") + 1) : (arg === "-c" || arg === "--config") ? kept[i + 1] ?? "" : null;
    if (value !== null && codexWideningKey(value.split("=")[0].trim())) {
      if (!inline) i++;
      continue;
    }
    out.push(arg);
  }
  return out;
}

/** codex app-server：`thread/start|resume|fork` 的 `sandbox`。 */
export const codexThreadSandbox = (confine?: WriteConfinement): string =>
  confine ? "workspace-write" : "danger-full-access";

/** codex app-server：`turn/start` 的 `sandboxPolicy`。 */
export const codexTurnSandboxPolicy = (confine?: WriteConfinement): Record<string, unknown> =>
  confine
    ? { type: "workspaceWrite", writableRoots: [confine.writeRoot], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true }
    : { type: "dangerFullAccess" };

function dropOptions(args: readonly string[], options: readonly string[], switches: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (switches.includes(arg) || options.some((option) => arg.startsWith(`${option}=`))) continue;
    if (options.includes(arg)) { i++; continue; }
    kept.push(arg);
  }
  return kept;
}

function isWithin(root: string, path: string): boolean {
  const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
  const a = norm(root);
  const b = norm(path);
  return b === a || b.startsWith(`${a}/`);
}
