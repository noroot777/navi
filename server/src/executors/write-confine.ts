// 「这一回合只许写一个目录、只许读看得见的」：Bot 的对话回合（docs/bots.md §1：对项目只读，只能写自己的家目录；
// §7、§8：勾掉的项目看不到，以主人的权限为上限）。
//
// **读是白名单，不是黑名单**。「默认全盘可读、再拒掉几处」守不住：拒读项一碰上目录重叠（看不见的父项目里有个看得见
// 的子项目）就只能整项放弃，没列到的地方（CLI 自己存的会话）也就漏了。所以分三层，更具体的路径说了算：
//   ① 拒读：整片的用户数据区（`/Users`、`/Volumes` …）、Navi 自己的数据、看不见的项目、CLI 的配置与会话（hiddenPaths）；
//   ② 开口：看得见的项目（只读）、家目录（可写）、几份只读文件（git 的全局配置、用户发给 Bot 的附件）；
//   ③ 开口里再拒：落在开口里的拒读项照拒（看不见的子项目、建在可见项目里的数据目录）。
// 同一路径既拒又开时按开 —— 那就是看得见的那个项目本身。系统目录（/usr、/System、/tmp …）不在用户数据区里，照常可读，
// 工具链才跑得起来；它们里面如果有 Navi 认得的东西（建在 /opt 下的看不见的项目），照样在①里点名拒。
//
// 边界由**执行器自己的沙箱**强制，不靠提示词（claude 2.1.283、codex 0.177.3 用预置脚本实测过，见提交说明）：
//  · claude：权限模式从 bypass 换成 acceptEdits（只自动放行工作目录里的编辑，别处的编辑在 -p 下没人批 = 拒）；读工具只放行
//    开口（Read 规则；开口外要问 = 拒），开口里的拒读项再 deny；Bash 进 Claude Code 自带的沙箱：写只限工作目录、网络默认不通、
//    读按 `sandbox.filesystem.denyRead / allowRead`（allowRead 在拒读区里开口，开口里更具体的 denyRead 照拒），关掉「出沙箱
//    重跑」。deny 压过用户自己配的 allow。沙箱起不来的平台上 Bash 不在自动放行之列，同样拒（失败即关闭）。
//  · codex：权限配置档（`default_permissions` + `[permissions.<档>.filesystem]`）：根只读、①none、②read / 家目录 write、
//    ③none，最具体的那条生效；`/tmp`、`$TMPDIR` 不可写；网络不通；审批策略 never = 沙箱拒了就是拒了。exec 走 `-c`，
//    app-server 走线程参数的 `config`（线程和回合不再单传 sandbox，免得盖掉配置档）。
// 目录名里的通配字符两边都要转义，各有各的写法（claude-paths.ts、codex-paths.ts）。
// 两边都把执行器 profile 里能把沙箱改回去的参数摘掉（同计划回合的 planSafeExtraArgs）。
// agy 的规则语义不一样（拒压过一切、要问人就断轮），单独在 agy-confine.ts。
//
// 规则在回合起跑时定下，整轮不变 —— CLI 不支持中途换。读的范围在这一轮里变窄（取消勾选、主人失去权限、项目改路径），
// 正在跑的这一轮照旧读完，下一轮按新的范围起；要立刻生效由用户自己停掉这一轮（用户 2026-12-14 拍板）。
//
// Navi 自己的 MCP 服务不在沙箱里（由 CLI 直接拉起），它走回合凭证，项目可见性由服务端按同一份设置裁
// （auth/visibility.ts）。服务端代跑的进程也不在执行器的沙箱里：哨兵另套一层同样范围的系统沙箱（command-confine.ts），
// 托管服务 Bot 不许起（bot/registry.ts）。
import { expandHome } from "../git.js";
import { claudeRuleExact, claudeRulePath, claudeSandboxFilesystem } from "./claude-paths.js";
import { planSafeExtraArgs } from "./claude-plan-gate.js";
import { codexFilesystem, codexWorkspaceRoots, type CodexFilesystem } from "./codex-paths.js";

export interface WriteConfinement {
  /** 唯一可写的目录（Bot 的家目录，也是这一回合的 cwd）。 */
  writeRoot: string;
  /** 开口：读得到、但再显式拒写一遍的目录（Bot 看得见的项目）。 */
  protectedPaths: string[];
  /** 拒读：用户数据区、Navi 自己的数据、看不见的项目、CLI 的配置与会话。落在开口里的照拒。 */
  hiddenPaths: string[];
  /** 开口：拒读区里单独放行、只读的文件（git 的全局配置，没有它 git 直接报错退出；用户发给 Bot 的附件）。 */
  readFiles?: string[];
}

/** 反斜杠只在 Windows 上是分隔符，别处是名字的一部分。 */
const slashed = (path: string) => process.platform !== "win32" && path.startsWith("/") ? path : path.replace(/\\/g, "/");
const norm = (value: string) => slashed(expandHome(value)).replace(/\/+$/, "");
const uniq = (paths: readonly string[]) => [...new Set(paths.map(norm).filter(Boolean))];

/** 这一回合读得到的范围：开口（目录、文件）和拒读（已去掉跟开口完全相同的那几项）。 */
export function readScope(confine: WriteConfinement): { root: string; dirs: string[]; files: string[]; denied: string[] } {
  const root = norm(confine.writeRoot);
  const dirs = uniq(confine.protectedPaths).filter((path) => path !== root);
  const files = uniq(confine.readFiles ?? []);
  const open = new Set([root, ...dirs, ...files]);
  return { root, dirs, files, denied: uniq(confine.hiddenPaths).filter((path) => !open.has(path)) };
}

/** 拒读项里落在某个开口之内的（③）：读工具的 deny 规则只列这些 —— 整片的拒读区列进去会把开口一起压死。 */
function carveOuts(scope: ReturnType<typeof readScope>): string[] {
  const opens = [scope.root, ...scope.dirs];
  return scope.denied.filter((path) => opens.some((open) => isWithin(open, path)));
}

/** claude：替换 `--dangerously-skip-permissions`。 */
export const CLAUDE_CONFINED_ARGS = ["--permission-mode", "acceptEdits"] as const;

// acceptEdits 下仍要问一句的工具里，不碰本机文件的这些放行（-p 下没人回答，不放行就等于不能用）。读文件的工具
// 不在这里：只按开口放行（claudeConfinedSettings）。`mcp__navi` = Navi 自己的全部工具（服务端按回合凭证再裁一遍）。
const CLAUDE_ALLOWED = ["mcp__navi", "WebFetch", "WebSearch", "TodoWrite", "Task"];

const claudeRule = (tool: "Edit" | "Read", path: string) => `${tool}(/${claudeRulePath(path)}/**)`;

/** claude 的 `--settings` 片段。调用方把它压在别的设置**之后**合并（同名键以这里为准）。 */
export function claudeConfinedSettings(confine: WriteConfinement, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  const scope = readScope(confine);
  const carved = carveOuts(scope);
  // 跟家目录有包含关系的不进拒写名单：deny 压过一切，列进去家目录也写不成了。那几个仍由 acceptEdits 那一层挡着。
  const noEdit = [...new Set([...scope.dirs, ...carved])]
    .filter((path) => !isWithin(scope.root, path) && !isWithin(path, scope.root));
  return {
    permissions: {
      defaultMode: "acceptEdits",
      allow: [
        ...CLAUDE_ALLOWED,
        ...[scope.root, ...scope.dirs].filter(claudeRuleExact).map((path) => claudeRule("Read", path)),
        ...scope.files.filter(claudeRuleExact).map((path) => `Read(/${claudeRulePath(path)})`),
      ],
      deny: [...noEdit.map((path) => claudeRule("Edit", path)), ...carved.map((path) => claudeRule("Read", path))],
    },
    sandbox: {
      enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
      filesystem: claudeSandboxFilesystem({ opens: [scope.root, ...scope.dirs, ...scope.files], denied: scope.denied }, platform),
    },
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

/** codex 权限配置档里的文件系统表。 */
export function codexBotFilesystem(confine: WriteConfinement): CodexFilesystem {
  const { root, dirs, files, denied } = readScope(confine);
  return codexFilesystem({ root, opens: [...dirs, ...files], denied });
}

/** 整个权限配置档。 */
function codexBotPermissions(confine: WriteConfinement): Record<string, unknown> {
  const { dirs, files } = readScope(confine);
  const roots = codexWorkspaceRoots([...dirs, ...files]);
  return {
    filesystem: codexBotFilesystem(confine),
    ...(roots.length ? { workspace_roots: Object.fromEntries(roots.map((path) => [path, true])) } : {}),
  };
}

/** `-c` 的值按 TOML 读；内联表的键一律加引号。 */
const toml = (value: unknown): string => typeof value === "object" && value !== null
  ? `{${Object.entries(value).map(([key, one]) => `${JSON.stringify(key)}=${toml(one)}`).join(",")}}`
  : JSON.stringify(value);

/** codex exec：替换 `--dangerously-bypass-approvals-and-sandbox`。 */
export function codexConfinedExecArgs(confine: WriteConfinement): string[] {
  return [
    "-c", 'approval_policy="never"',
    "-c", `default_permissions=${JSON.stringify(CODEX_BOT_PERMISSIONS)}`,
    ...Object.entries(codexBotPermissions(confine)).flatMap(([key, table]) => ["-c", `permissions.${CODEX_BOT_PERMISSIONS}.${key}=${toml(table)}`]),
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
    ? { config: { default_permissions: CODEX_BOT_PERMISSIONS, permissions: { [CODEX_BOT_PERMISSIONS]: codexBotPermissions(confine) } } }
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

/** `path` 是 `root` 本身或在它里面（两边都按同一套规整：展开 ~、统一斜杠、去尾斜杠）。 */
function isWithin(root: string, path: string): boolean {
  const a = norm(root);
  const b = norm(path);
  return b === a || b.startsWith(`${a}/`);
}
