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
//    重跑」。deny 压过用户自己配的 allow。Windows 上没有这层沙箱，换一份只靠规则的（claudeWindowsSettings）。
//  · codex：权限配置档（`default_permissions` + `[permissions.<档>.filesystem]`）：根只读、①none、②read / 家目录 write、
//    ③none，最具体的那条生效；Linux 上不是这么算的，另有写法（codex-paths.ts `linuxTable`）。`/tmp`、
//    `$TMPDIR` 不可写；网络不通；审批策略 never = 沙箱拒了就是拒了。exec 走 `-c`，app-server 走线程参数的 `config`（线程和回合不再单传 sandbox，免得盖掉配置档）。Windows 上不让用（planCodex）。
// 目录名里的通配字符两边都要转义，各有各的写法（claude-paths.ts、codex-paths.ts；claude 在 Windows 上见 windowsRulePath）。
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
import { realPath } from "./agy-scope-gate.js";
import { claudeRuleExact, claudeRulePath, claudeSandboxFilesystem } from "./claude-paths.js";
import { planSafeExtraArgs } from "./claude-plan-gate.js";
import { readGateHook } from "./claude-read-gate.js";
import { codexPlan, type CodexPlan, type CodexScope } from "./codex-paths.js";
import { askChild, surveyDisk, surveyLinks, type DiskSurvey } from "./disk-survey.js";

export interface WriteConfinement {
  /** 唯一可写的目录（Bot 的家目录，也是这一回合的 cwd）。 */
  writeRoot: string;
  /** 开口：读得到、但再显式拒写一遍的目录（Bot 看得见的项目）。 */
  protectedPaths: string[];
  /** 拒读：用户数据区、Navi 自己的数据、看不见的项目、CLI 的配置与会话。落在开口里的照拒。 */
  hiddenPaths: string[];
  /** 开口：拒读区里单独放行、只读的文件（git 的全局配置，没有它 git 直接报错退出；用户发给 Bot 的附件）。 */
  readFiles?: string[];
  /** 上面这些路径在盘上的情况（withDiskSurvey）。没有它，除了家目录什么都读不到。 */
  disk?: DiskSurvey;
  /** codex：上面这些在这一轮里落成的权限表，和没能开出来的（planCodex）。告诉 Bot 的、起跑用的都是这一份。 */
  codex?: CodexPlan;
}

/** 反斜杠只在 Windows 上是分隔符，别处是名字的一部分。 */
const slashed = (path: string) => process.platform !== "win32" && path.startsWith("/") ? path : path.replace(/\\/g, "/");
/** 这一份里路径的写法，也是 `disk` 里查东西用的键。 */
export const norm = (value: string) => slashed(expandHome(value)).replace(/\/+$/, "");
const uniq = (paths: readonly string[]) => [...new Set(paths.map(norm).filter(Boolean))];

/**
 * 范围列全之后、起跑之前过一道：把要到盘上问的先问好。`command` = 这一份要拿去关一条命令（command-confine.ts），里面是
 * 还要另外问的路径。
 */
export async function withDiskSurvey(confine: WriteConfinement, platform: NodeJS.Platform = process.platform, command?: readonly string[]): Promise<WriteConfinement> {
  const opens = uniq(confine.protectedPaths);
  if (platform !== "win32") {
    return { ...confine, disk: await surveyLinks({ opens, hidden: uniq(confine.hiddenPaths), others: uniq([confine.writeRoot, ...confine.readFiles ?? []]) }) };
  }
  // 一个开口都没有，也就没有「套在里面的」要认；关命令的那份名单例外，隐藏目录要一处处写进去拒。
  return { ...confine, disk: await surveyDisk({
    opens, hidden: opens.length || command ? uniq(confine.hiddenPaths) : [],
    others: uniq([confine.writeRoot, ...confine.readFiles ?? [], ...command ?? []]),
  }) };
}

export interface ReadScope { root: string; dirs: string[]; files: string[]; denied: string[] }

/** 比路径之前先过一道：Windows 上只差大小写的就是同一个目录（登记的写法常跟盘上的不一样）。 */
const sameCase = (path: string, platform: NodeJS.Platform) => platform === "win32" ? path.toLowerCase() : path;

/** 这一回合读得到的范围：开口（目录、文件）和拒读（已去掉跟开口完全相同的那几项）。 */
export function readScope(confine: WriteConfinement, platform: NodeJS.Platform = process.platform): ReadScope {
  const root = norm(confine.writeRoot);
  const dirs = uniq(confine.protectedPaths).filter((path) => path !== root);
  const files = uniq(confine.readFiles ?? []);
  const open = new Set([root, ...dirs, ...files].map((path) => sameCase(path, platform)));
  return { root, dirs, files, denied: uniq(confine.hiddenPaths).filter((path) => !open.has(sameCase(path, platform))) };
}

/**
 * 交给执行器的那一份：登记的写法和解开软链接（联接）之后的真实路径都写上。放行要两种都对得上，拒读得按真实位置才认得出它
 * 落在哪个开口里；执行器自己遇到指向别处的软链接不替人解。`homes` = 家目录的几种写法，`links` = 拒读区里通到开口的软链接，
 * 只放行它们自己，不含指着的地方。
 */
export function spelledScope(confine: WriteConfinement, platform: NodeJS.Platform = process.platform): ReadScope & { homes: string[]; links: string[] } {
  // 盘上的事都由子进程问过了（disk-survey.ts），这里不碰盘。没问到的开口不放行。
  const disk: Pick<DiskSurvey, "real" | "alsoHidden" | "shut" | "links" | "stuck"> = confine.disk ?? { real: {}, alsoHidden: [], links: {}, stuck: [], shut: uniq(confine.protectedPaths).map((path) => ({ path, why: "" })) };
  const shut = new Set(disk.shut.map(({ path }) => path));
  const spellings = (paths: readonly string[]) => uniq(paths).flatMap((path) => [path, disk.real[path] ?? path]);
  const homes = uniq(spellings([confine.writeRoot]));
  const hidden = spellings(confine.hiddenPaths);
  const stuck = new Set(disk.stuck);
  const scope = readScope({
    writeRoot: confine.writeRoot, protectedPaths: [...homes, ...spellings(uniq(confine.protectedPaths).filter((path) => !shut.has(path)))],
    // Windows 上没放行就读不到；别处的命令默认读得到用户数据区以外的，要点名拒。
    hiddenPaths: [...hidden, ...disk.alsoHidden, ...(platform === "win32" ? [] : spellings([...shut]))],
    // `~/.config/git` 可能就是指向一个看不见的项目的软链接：不能因为它把整个项目放开。
    readFiles: spellings(confine.readFiles ?? []).filter((path) => !hidden.includes(path) && !stuck.has(path)),
  }, platform);
  // 盘断着的那几个，外面已经整片拒掉的就不写：执行器会挨个去解真实路径，一碰就跟着卡住。
  const opens = [scope.root, ...scope.dirs, ...scope.files];
  const spare = (path: string) => stuck.has(path) && !opens.some((open) => isWithin(open, path, platform))
    && scope.denied.some((outer) => !stuck.has(outer) && isWithin(outer, path, platform));
  const denied = scope.denied.filter((path) => !spare(path));
  return { ...scope, denied, homes, links: [...new Set(Object.values(disk.links).flat())].filter((link) => denied.some((path) => isWithin(path, link, platform))) };
}

/** 查过盘的给出真实路径，不再碰盘；没列在范围里的（执行器自己的目录一类，都在本机）就地解。 */
export const realIn = ({ disk }: WriteConfinement) => (path: string): string => disk?.real[path] ?? realPath(path);

/** 拒读项里落在某个开口之内的（③）：读工具的 deny 规则只列这些 —— 整片的拒读区列进去会把开口一起压死。 */
function carveOuts(scope: ReadScope, platform: NodeJS.Platform): string[] {
  const opens = [scope.root, ...scope.dirs];
  return scope.denied.filter((path) => opens.some((open) => isWithin(open, path, platform)));
}

/** claude：替换 `--dangerously-skip-permissions`。 */
export const CLAUDE_CONFINED_ARGS = ["--permission-mode", "acceptEdits"] as const;

// acceptEdits 下仍要问一句的工具里，不碰本机文件的这些放行（-p 下没人回答，不放行就等于不能用）。读文件的工具
// 不在这里：只按开口放行（claudeConfinedSettings）。`mcp__navi` = Navi 自己的全部工具（服务端按回合凭证再裁一遍）。
const CLAUDE_ALLOWED = ["mcp__navi", "WebFetch", "WebSearch", "TodoWrite", "Task"];

/** claude 的命令行工具。拒整个工具，模型那边就看不到它，子智能体也一样。 */
const CLAUDE_SHELLS = ["Bash", "PowerShell"];

const claudeRule = (tool: "Edit" | "Read", path: string) => `${tool}(/${claudeRulePath(path)}/**)`;

/** claude 的 `--settings` 片段。调用方把它压在别的设置**之后**合并（同名键以这里为准）。 */
export function claudeConfinedSettings(confine: WriteConfinement, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  if (platform === "win32") return claudeWindowsSettings(confine);
  const { homes, links, ...scope } = spelledScope(confine, platform);
  const carved = carveOuts(scope, platform);
  // 跟家目录有包含关系的不进拒写名单：deny 压过一切，列进去家目录也写不成了。那几个仍由 acceptEdits 那一层挡着。
  const noEdit = [...new Set([...scope.dirs, ...carved])]
    .filter((path) => !homes.some((home) => isWithin(home, path, platform) || isWithin(path, home, platform)));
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
      filesystem: claudeSandboxFilesystem({ opens: [scope.root, ...scope.dirs, ...scope.files], links, denied: scope.denied.filter((path) => !links.includes(path)) }, realIn(confine), platform),
    },
  };
}

/**
 * 规则里的 Windows 路径：claude 先把 `D:\x` 换成 `/d/x` 再比，共享路径 `\\主机\共享` 本来就是两个斜杠开头，都不分大小写。
 * 规则是 gitignore 的写法，目录名里的 `[` 要转义。
 */
const windowsRulePath = (path: string) =>
  path.replace(/^([a-z]):/i, (_match, drive: string) => `//${drive.toLowerCase()}`).replaceAll("[", "\\[");

/**
 * Windows 上的那一份（claude 2.1.292，真机逐条试过）：
 *  · **命令行工具整个关掉**。那儿没有系统沙箱兜底，claude 只看命令像不像只读的：开口放开之后，`grep -r`、`find`、`ls -R`、带
 *    通配符的 `cat` 指着看得见的项目就直接放行，把套在里面的看不见的子项目一起读出来。文件工具不会：Read、Grep、Glob
 *    逐个文件比拒读规则，大小写、共享路径、`\\?\`、短名、联接都绕不过去。
 *  · **不传 `sandbox`**。claude 的 Windows 沙箱眼下没开放，看它自带的程序，做法跟 codex 那边一样（planCodex），是往目录上加拒绝
 *    权限、给不存在的路径建占位目录。拒读名单里有整个用户目录，哪天开放了就会改到用户原有的权限。
 *  · **另加一道钩子替人答话**：共享里的、名字像短名的，规则放行了 claude 也还要问（claude-read-gate.ts）。
 */
function claudeWindowsSettings(confine: WriteConfinement): Record<string, unknown> {
  const { homes, ...scope } = spelledScope(confine, "win32");
  const carved = carveOuts(scope, "win32");
  const noEdit = [...scope.dirs, ...carved]
    .filter((path) => !homes.some((home) => isWithin(home, path, "win32") || isWithin(path, home, "win32")));
  // 拒的可能是文件也可能是目录：`x/**` 只管里面的东西，管不到 x 自己。
  const rules = (tool: "Edit" | "Read", path: string) => [`${tool}(${windowsRulePath(path)})`, `${tool}(${windowsRulePath(path)}/**)`];
  return {
    permissions: {
      defaultMode: "acceptEdits",
      allow: [
        ...CLAUDE_ALLOWED,
        ...[scope.root, ...scope.dirs].map((path) => `Read(${windowsRulePath(path)}/**)`),
        ...scope.files.map((path) => `Read(${windowsRulePath(path)})`),
      ],
      deny: [...CLAUDE_SHELLS, ...noEdit.flatMap((path) => rules("Edit", path)), ...carved.flatMap((path) => rules("Read", path))],
    },
    sandbox: { enabled: false },
    hooks: readGateHook({ open: [scope.root, ...scope.dirs, ...scope.files], denied: carved }),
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

export const CODEX_WINDOWS_REFUSAL = "codex 在 Windows 上不能当 Bot：它的沙箱挡读取的办法是往目录上加拒绝权限，会改掉你用户目录里所有文件的权限，"
  + "还会把不存在的文件路径建成文件夹。请换成 claude。";

/** Linux 上以 root 跑 Navi 时。0.177.3 实测：沙箱里的 `/proc` 是可写的，root 改得动 `/proc/sys` 里的内核参数。 */
export const CODEX_ROOT_REFUSAL = "Navi 以 root 身份跑在 Linux 上时，codex 不能当 Bot：它的沙箱关不住 root，里面的命令改得了系统的内核参数，"
  + "能借它跳出沙箱去改项目。请换一个普通用户跑 Navi，或者换成 claude。";

/**
 * 定下这一轮 codex 的权限配置档（写法见 codex-paths.ts）。拼提示词之前调一次，之后只取它定下的那份（codexPlanned）。
 *
 * Windows 上直接拒，codex 0.149.1 在真机上没有一档能用：
 *  · elevated：给拒读的目录加上能继承的拒绝权限（针对 CodexSandboxUsers 组），底下每个文件都被改到，名单清空之后也撤不掉；
 *    `navi.db-wal` 这种还不存在的路径被建成了目录。
 *  · unelevated、没配沙箱：带着拒读项起不了会话（`cannot enforce deny-read restrictions directly`）。
 */
export async function planCodex(confine: WriteConfinement, platform: NodeJS.Platform = process.platform): Promise<WriteConfinement & { codex: CodexPlan }> {
  if (platform === "win32") throw new Error(CODEX_WINDOWS_REFUSAL);
  const scope = codexScope(confine, platform);
  if (platform !== "linux") return { ...confine, codex: codexPlan(scope, platform) };
  const { lines: [plan], silent } = await askChild<CodexPlan>("codex-plan-child", scope, PLAN_MS);
  if (!plan) throw new Error(`codex 这一轮起不来：起跑前要看一遍这台机器上有哪些目录，${silent}。可能有哪块盘断开了，接上它或者卸掉它再发一次。`);
  return { ...confine, codex: plan };
}

/**
 * 给 codex 看的范围。放行的写成软链接，codex 自己也会换成它指着的地方；拒读的写成软链接就只拒那个链接：所以只写真实位置。Linux 上
 * 放行的两种写法都留着，它是一处处挂进去的，换个写法也挂得上。
 */
export function codexScope(confine: WriteConfinement, platform: NodeJS.Platform = process.platform): CodexScope {
  const scope = spelledScope(confine, platform);
  const real = realIn(confine);
  const { root, denied } = scope;
  // 家目录自己的真实位置也在开口里，它另外写成可写的。
  const [dirs, files] = [scope.dirs, scope.files].map((paths) => paths.filter((path) => real(path) !== real(root)));
  if (platform === "linux") return { root, dirs, files, denied, real: Object.fromEntries([root, ...dirs, ...files, ...denied].map((path) => [path, real(path)])) };
  const reals = (paths: readonly string[]) => [...new Set(paths.map(real))];
  return { root: real(root), dirs: reals(dirs), files: reals(files), denied: reals(denied), real: {} };
}

/** 没定过就不起，不在这里补算：补出来的跟告诉 Bot 的可能不是一个样子。 */
export function codexPlanned({ codex }: WriteConfinement): CodexPlan {
  if (!codex) throw new Error("codex 的只读范围还没定下来，这一轮不能起跑（prepareConfine 没有调）");
  return codex;
}

/** `-c` 的值按 TOML 读；内联表的键一律加引号。 */
const toml = (value: unknown): string => typeof value === "object" && value !== null
  ? `{${Object.entries(value).map(([key, one]) => `${JSON.stringify(key)}=${toml(one)}`).join(",")}}`
  : JSON.stringify(value);

/** 平常几十毫秒；目录特别多的机器给足时间。 */
const PLAN_MS = 10_000;

/** Linux 上一个参数连结尾那个 0 最多这么多字节，超了进程起不来，只报一句 `E2BIG`。 */
const LINUX_ARG_BYTES = 131_072;

/** codex exec：替换 `--dangerously-bypass-approvals-and-sandbox`。 */
export function codexConfinedExecArgs(confine: WriteConfinement, platform: NodeJS.Platform = process.platform): string[] {
  const args = [
    "-c", 'approval_policy="never"',
    "-c", `default_permissions=${JSON.stringify(CODEX_BOT_PERMISSIONS)}`,
    ...Object.entries(codexPlanned(confine).permissions).flatMap(([key, table]) => ["-c", `permissions.${CODEX_BOT_PERMISSIONS}.${key}=${toml(table)}`]),
  ];
  if (platform === "linux" && args.some((arg) => Buffer.byteLength(arg) >= LINUX_ARG_BYTES)) {
    throw new Error("这一轮起不来：要列给 codex 的路径太长，超过了 Linux 一个参数的上限。请少勾几个项目，或者换成 claude。");
  }
  return args;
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
    ? { config: { default_permissions: CODEX_BOT_PERMISSIONS, permissions: { [CODEX_BOT_PERMISSIONS]: codexPlanned(confine).permissions } } }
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
function isWithin(root: string, path: string, platform: NodeJS.Platform): boolean {
  const a = sameCase(norm(root), platform);
  const b = sameCase(norm(path), platform);
  return b === a || b.startsWith(`${a}/`);
}
