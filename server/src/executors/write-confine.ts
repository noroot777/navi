// 「这一回合只许写一个目录、只许读看得见的」：Bot 的对话回合（docs/bots.md §1：对项目只读，只能写自己的家目录；
// §7、§8：勾掉的项目看不到，以主人的权限为上限）。
//
// 读写边界都由**执行器自己的沙箱**强制，不靠提示词：
//  · claude：权限模式从 bypass 换成 acceptEdits（只自动放行工作目录里的编辑，别处的编辑在 -p 下没人批 = 拒），
//    Bash 进 Claude Code 自带的沙箱（写只限工作目录、网络默认不通），关掉「出沙箱重跑」那个口子；看得见的项目
//    再显式拒写一遍、看不见的拒读（Read / Edit 规则同时约束对应工具和沙箱里的 Bash）—— deny 压过用户自己配的
//    allow，用户 settings 里一条宽泛的放行也开不了口子。沙箱起不来的平台上 Bash 不在自动放行之列，同样拒（失败即关闭）。
//  · codex：权限配置档（`default_permissions` + `[permissions.<档>.filesystem]`，codex 0.177 实测）：根目录只读、
//    家目录可写、看不见的那些 none（连列目录都不行）；`/tmp`、`$TMPDIR` 不在可写之列；网络不通；审批策略 never =
//    沙箱拒了就是拒了，不会升级成越权重跑。exec 走 `-c`，app-server 走线程参数的 `config`（线程和回合不再单传
//    sandbox，免得盖掉配置档）。
// 两边都把执行器 profile 里能把沙箱改回去的参数摘掉（同计划回合的 planSafeExtraArgs）。
//
// Navi 自己的 MCP 服务不在沙箱里（由 CLI 直接拉起），它走回合凭证，项目可见性由服务端按同一份设置裁
// （auth/visibility.ts）。服务端代跑的进程（哨兵、托管服务）也不在沙箱里，所以 Bot 一律不许起（bot/registry.ts）。
import { expandHome } from "../git.js";
import { planSafeExtraArgs } from "./claude-plan-gate.js";

export interface WriteConfinement {
  /** 唯一可写的目录（Bot 的家目录，也是这一回合的 cwd）。 */
  writeRoot: string;
  /** 读得到、但再显式拒写一遍的目录（Bot 看得见的项目）。 */
  protectedPaths: string[];
  /** 连读都不许读的路径（看不见的项目、别的 Bot 的家目录、Navi 自己的运行记录 / 上传 / 数据库）。 */
  hiddenPaths: string[];
}

const norm = (value: string) => expandHome(value).replace(/\\/g, "/").replace(/\/+$/, "");

/**
 * 真正拒读的那些。是家目录或某个看得见的项目的**上级**的跳过：拒读压过一切，列进去它们也读不成了
 * （项目建在 ~ 这种大目录上时，那个大目录本身就藏不住，只能靠它底下看不见的项目各自拒读）。
 */
function hiddenOf(confine: WriteConfinement): string[] {
  const keep = [confine.writeRoot, ...confine.protectedPaths].map(norm);
  return [...new Set(confine.hiddenPaths.map(norm).filter(Boolean))]
    .filter((path) => !keep.some((kept) => isWithin(path, kept)));
}

/** claude：替换 `--dangerously-skip-permissions`。 */
export const CLAUDE_CONFINED_ARGS = ["--permission-mode", "acceptEdits"] as const;

// acceptEdits 下仍要问一句的工具里，只读、不写本机文件的这些放行（-p 下没人回答，不放行就等于不能用）。
// `mcp__navi` = Navi 自己的全部工具（服务端按回合凭证再裁一遍）。
const CLAUDE_ALLOWED = ["mcp__navi", "Read", "Glob", "Grep", "LS", "WebFetch", "WebSearch", "TodoWrite", "Task"];

const claudeRule = (tool: "Edit" | "Read", path: string) => `${tool}(/${path}/**)`;

/** claude 的 `--settings` 片段。调用方把它压在别的设置**之后**合并（同名键以这里为准）。 */
export function claudeConfinedSettings(confine: WriteConfinement): Record<string, unknown> {
  // 跟家目录有包含关系的（项目建在家目录里、或者项目就是 ~ 这种大目录）不进拒写名单：deny 压过一切，
  // 列进去家目录也写不成了。那几个仍由 acceptEdits 那一层挡着。
  const root = norm(confine.writeRoot);
  const hidden = hiddenOf(confine);
  const noEdit = [...new Set([...confine.protectedPaths.map(norm).filter(Boolean), ...hidden])]
    .filter((path) => !isWithin(root, path) && !isWithin(path, root));
  return {
    permissions: {
      defaultMode: "acceptEdits",
      allow: CLAUDE_ALLOWED,
      deny: [...noEdit.map((path) => claudeRule("Edit", path)), ...hidden.map((path) => claudeRule("Read", path))],
    },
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

/** Navi 给 Bot 回合起的那个权限配置档的名字。 */
export const CODEX_BOT_PERMISSIONS = "navi_bot";

/** codex 权限配置档里的文件系统表：根只读，家目录可写，看不见的 none（更具体的路径优先）。 */
export function codexBotFilesystem(confine: WriteConfinement): Record<string, "read" | "write" | "none"> {
  const table: Record<string, "read" | "write" | "none"> = { ":minimal": "read", "/": "read" };
  for (const path of hiddenOf(confine)) table[path] = "none";
  table[norm(confine.writeRoot)] = "write";
  return table;
}

/** codex exec：替换 `--dangerously-bypass-approvals-and-sandbox`。 */
export function codexConfinedExecArgs(confine: WriteConfinement): string[] {
  const table = Object.entries(codexBotFilesystem(confine)).map(([path, access]) => `${JSON.stringify(path)}=${JSON.stringify(access)}`);
  return [
    "-c", 'approval_policy="never"',
    "-c", `default_permissions=${JSON.stringify(CODEX_BOT_PERMISSIONS)}`,
    "-c", `permissions.${CODEX_BOT_PERMISSIONS}.filesystem={${table.join(",")}}`,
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

/** codex app-server：`thread/start|resume|fork` 的沙箱参数。只读回合不传 sandbox，改由 `config` 选配置档。 */
export const codexThreadSandbox = (confine?: WriteConfinement): Record<string, unknown> =>
  confine
    ? { config: { default_permissions: CODEX_BOT_PERMISSIONS, permissions: { [CODEX_BOT_PERMISSIONS]: { filesystem: codexBotFilesystem(confine) } } } }
    : { sandbox: "danger-full-access" };

/** codex app-server：`turn/start` 的 `sandboxPolicy`。只读回合不传（传了会盖掉线程选的配置档）。 */
export const codexTurnSandboxPolicy = (confine?: WriteConfinement): Record<string, unknown> =>
  confine ? {} : { sandboxPolicy: { type: "dangerFullAccess" } };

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
  const a = norm(root);
  const b = norm(path);
  return b === a || b.startsWith(`${a}/`);
}
