// agy（Antigravity CLI）的「只许写一个目录、只许读看得见的」（范围与三层口径见 write-confine.ts）。
//
// 边界是 agy 自己的两层，都由会话级 `--settings` 给，不动用户的配置文件：命令进系统沙箱（macOS sandbox-exec），文件工具按
// 同一份 `read_file / write_file` 规则判，没放行的要问人 = `-p` 下拒。下面几条是 1.6.2（macOS）上用真 CLI 试出来的，
// 沙箱那几条对着它现生成的 sandbox-exec 配置核过（`~/.gemini/sandbox/profiles`，命令在跑时才有）：
//  · **deny 压过 allow，不看谁更具体**。所以拒读项里包着开口的那几片不能写成规则 —— 它们本来就看不见，不写也读不到；
//    只有「落在开口里、自己又包着家目录」的表达不了，直接拒跑。
//  · **沙箱自带一批可写的地方**（临时目录、缓存 …，见 defaultOpen）。可写的只剩家目录靠两样：那批自带的点名拒写，再把
//    用户目录到家目录之间每一层的旁支也全拒掉（新版本多放开一处，多半还是在用户目录里）。家目录自己落在自带的某一处
//    里就拒不了它，直接拒跑。拒写会连里面放行了的读一起收掉（只有拒的正好是放行的那个目录才留得住读），所以系统目录、
//    包着开口的旁支不能这么拒，看得见的项目落在自带的某一处里也只能拒跑。
//    剩一处拒不掉：这场对话自己在 `brain` 下的那个目录，在 `--gemini_dir` 里，只有它自己用。
//  · **`command(...)` 的放行让命令直接出沙箱**，`read_url` 的放行会给沙箱开网，deny 都压不住。用户存过的放行、自己配的
//    MCP、钩子、插件全在 `.gemini` 里，所以这一轮不读那一份：`--gemini_dir` 换成 Navi 的（writeOwnConfig），每次起跑
//    整份重写，沙箱里改不了。登录在系统钥匙串里，不受影响。
//  · agy 会从工作目录的 `.agents` 等几个目录加载钩子、MCP、插件，**在沙箱外执行，没标信任的目录也照样加载**；`AGENTS.md`
//    是软链接时会把指着的文件读进提示词。所以这几项 Bot 不能写，起跑前还要把别的执行器期间留下的挪走。
import { mkdirSync, lstatSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NAVI_MCP_SERVER_NAME, NAVI_TURN_IDENTITY_ENV } from "@navi/shared/mcp";
import { realPath, within, type AgyScope } from "./agy-scope-gate.js";
import { naviMcpServer } from "./navi-mcp-inject.js";
import { shq } from "./spawn.js";
import { readScope, type WriteConfinement } from "./write-confine.js";

/** agy 认的几个配置目录名（docs/customization-discovery），加上能带环境变量的 `.gemini`。 */
const CONFIG_DIRS = [".agents", ".agent", "_agents", "_agent", ".gemini"];
const RULE_FILES = ["AGENTS.md", "GEMINI.md"];
/** 从家目录里挪走的东西放这儿，不删。 */
const SET_ASIDE = ".navi-set-aside";
/** agy 自己存会话的地方（`<.gemini>/antigravity-cli` 下）。 */
const AGY_SESSIONS = ["brain", "conversations", "conversation_summaries.db", "implicit", "history.jsonl", "log", "media_cas"];

type SpawnEnv = Readonly<Record<string, string | undefined>>;

export interface AgyConfineOpts {
  confine: WriteConfinement;
  withoutNaviMcp?: boolean;
  /** agy 进程实际拿到的整份环境：临时目录、缓存在哪由它定。 */
  env: SpawnEnv;
  platform?: NodeJS.Platform;
}

/**
 * 这个家目录对应的 agy 自己那份 `.gemini`（会话也在里面，续聊靠它，所以按家目录长期留着）。放在家目录旁边：放进去
 * 就归 Bot 写了。家目录删掉时一起删（bot/routes.ts、toolless-cli.ts）。
 */
export const agyStateDir = (root: string): string => join(dirname(root), ".agy", basename(root));

/** 对话那一份；一次性调用的是 `sealed`。两种各用一份：压缩上下文跟对话共用家目录，同一份配置会被后起的那个改掉。 */
export const agyChatDir = (root: string): string => join(agyStateDir(root), "chat");

/** 替换 agy 的固定参数。这一轮保证不了只读就抛，原因原样给用户；抛的时候家目录里的东西都没动过。 */
export function agyConfinedArgs(opts: AgyConfineOpts): string[] {
  // 沙箱自带哪些可写的地方是逐个系统的事，只在 macOS 上核过。
  if ((opts.platform ?? process.platform) !== "darwin") throw new Error("agy 的只读沙箱只在 macOS 上验证过，请换成 claude 或 codex");
  // 没有回合身份的 navi 调用落到服务端就是本机请求（压缩上下文那种一次性调用），不给。
  const navi = !opts.withoutNaviMcp && !!opts.env[NAVI_TURN_IDENTITY_ENV.taskId];
  const { writeRoot } = opts.confine;
  const geminiDir = navi ? agyChatDir(writeRoot) : join(agyStateDir(writeRoot), "sealed");
  const { settings, scope } = agyConfinedSettings(opts.confine, { env: opts.env, navi, geminiDir });
  writeOwnConfig(geminiDir, scope, navi ? { [NAVI_MCP_SERVER_NAME]: naviMcpServer(opts.env) } : {});
  setAsideStrays(scope.root);
  return [
    "--output-format", "stream-json", "--sandbox",
    // 不接共享的常驻服务：那个进程带的是它自己起来时的环境，回合身份到不了 navi MCP。
    "--no-server",
    "--gemini_dir", geminiDir,
    "--settings", JSON.stringify(settings),
    "--add-dir", scope.root,
    "--print-timeout", "24h",
  ];
}

const KEPT_OPTIONS = ["model", "effort", "print-timeout"];

/** profile / 单次额外参数只留跟权限无关的那几个：能放宽的太多（模式、设置、加目录、远程、接别的服务），列不全。 */
export function agyConfinedExtraArgs(args: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const [, name, inline] = /^--?([\w-]+)(=.*)?$/s.exec(args[i]) ?? [];
    if (!name || !KEPT_OPTIONS.includes(name)) continue;
    if (inline !== undefined) kept.push(args[i]);
    else if (i + 1 < args.length) kept.push(args[i], args[++i]);
  }
  return kept;
}

/** 规则里既写原样路径、也写解开软链接之后的（macOS 的 /tmp、/var）。 */
const spellings = (path: string) => [...new Set([path, realPath(path)])];
/** 规则写不出来的：带 `*` 的那条拒读，命令沙箱当没有。别的符号（括号、`?` …）都按字面认，1.6.4 上逐个试过。 */
const unwritable = (path: string) => /[*\n]/.test(path);

// 包不包含按解开软链接之后的比：临时目录一处写 /var、一处写 /private/var。
const holds = (outer: string, inner: string) => within(realPath(outer), realPath(inner));

/** agy 数据目录里沙箱自带可写的几处：拒上一级压不住，要逐个点名。 */
const AGY_OPEN = ["browser_recordings", "html_artifacts", "knowledge", "memory", "plugin_data", "scratch", "worktrees"];

/** agy 的沙箱不用谁放行就能写的地方。 */
function defaultOpen(home: string, env: SpawnEnv): string[] {
  const inHome = ["Library/Caches", ".cache", ".npm", ".cargo", "Library/Application Support/go", "memory"].map((name) => join(home, name));
  const given = [env.TMPDIR, env.XDG_CACHE_HOME].filter((path): path is string => !!path?.startsWith("/"));
  return ["/tmp", "/private/tmp", "/private/var/folders", tmpdir(), ...inHome, ...given];
}

/** 用户目录到 `root` 之间每一层里的旁支。 */
function besides(root: string, home: string): string[] {
  const [top, path] = [realPath(home), realPath(root)];
  if (path === top || !within(top, path)) return [];
  const dir = dirname(path);
  return [...besides(dir, home), ...readdirSync(dir).map((name) => join(dir, name)).filter((one) => one !== path)];
}

export function agyConfinedSettings(
  confine: WriteConfinement, { env, navi, geminiDir }: { env: SpawnEnv; navi: boolean; geminiDir: string },
): { settings: Record<string, unknown>; scope: AgyScope } {
  const home = env.HOME || homedir();
  const { root, dirs, files, denied } = readScope(confine);
  const opens = [root, ...dirs, ...files];
  const holdsOpening = (path: string) => opens.some((open) => holds(path, open));
  const inOpening = (path: string) => opens.some((open) => holds(open, path));

  const selfOpen = defaultOpen(home, env);
  for (const path of selfOpen) {
    if (holds(path, root)) throw new Error(`agy 的沙箱默认放开 ${path}，家目录在它里面就没法只放开家目录（${root}），请换成 claude 或 codex`);
    if (holdsOpening(path)) throw new Error(`agy 的沙箱默认放开 ${path}，看得见的项目在它里面就没法只读，请换成 claude 或 codex，或者把那个项目从可见项目里去掉`);
  }
  const hidden = [...denied, join(home, ".gemini")].filter((path) => {
    if (inOpening(path) && holds(path, root)) {
      throw new Error(`看得见的项目里包着 Navi 自己的数据（${path}），agy 的规则没法只挡住这一块，请换成 claude 或 codex`);
    }
    if (!inOpening(path) && holdsOpening(path)) return false;
    // 用户目录下的本来就看不见，规则写不出来也不要紧；别处的（开口里、系统目录里）必须写得出来。
    return !(unwritable(path) && holds(home, path) && !inOpening(path));
  });
  const agyData = join(geminiDir, "antigravity-cli");
  // 名字原样拼在解开的家目录后面，不解它自己：留着的 `AGENTS.md → 别处` 这时还没挪走。
  const locked = [...CONFIG_DIRS, ...RULE_FILES].flatMap((name) => spellings(root).map((dir) => join(dir, name)));
  const outside = [
    ...dirs, ...files, ...selfOpen,
    geminiDir, join(dirname(geminiDir), "memory"), ...AGY_OPEN.map((name) => join(agyData, name)),
    // 旁支里规则写不出来的跳过：自带可写的已经点过名，剩下的本来就写不了。
    ...besides(root, home).filter((path) => !unwritable(path) && !holdsOpening(path)),
  ].filter((path) => !holds(path, root));

  const rule = (action: string, paths: readonly string[]) => [...new Set(paths)].map((path) => {
    if (unwritable(path)) throw new Error(`路径里有 agy 规则写不了的字符，没法保证只读：${path}`);
    return `${action}(${path})`;
  });
  const both = (paths: readonly string[]) => paths.flatMap(spellings);
  return {
    settings: {
      enableTerminalSandbox: true,
      toolPermission: "proceed-in-sandbox",
      // 空串 = 默认模式。
      agentMode: "",
      // 有些机器上没标信任的目录不加载钩子。
      trustedWorkspaces: [root],
      permissions: {
        allow: [...rule("read_file", both(opens)), ...rule("write_file", both([root])), ...(navi ? [`mcp(${NAVI_MCP_SERVER_NAME}/*)`] : [])],
        ask: [],
        deny: [
          ...rule("write_file", [...locked, ...both(outside)]),
          // 文件工具默认读得到 agy 存的别的会话。
          ...rule("read_file", both([...hidden, ...selfOpen.filter((path) => holds(home, path)), ...AGY_SESSIONS.map((name) => join(agyData, name))])),
        ],
      },
    },
    scope: {
      root,
      // 文件工具要读它自己的 MCP 说明才调得了工具。
      open: [...dirs, ...files, ...["mcp", "builtin"].map((name) => join(agyData, name))],
      denied: hidden.filter(inOpening), locked, navi,
    },
  };
}

/** 家目录里 agy 会加载的，挪进 `.navi-set-aside`。半路挪不动就把挪走的放回去。 */
function setAsideStrays(root: string): void {
  // 名字不分大小写地比：macOS 上 `.AGENTS` 就是 `.agents`。
  const same = (names: readonly string[], name: string) => names.some((one) => one.toLowerCase() === name.toLowerCase());
  const moved: [from: string, to: string][] = [];
  try {
    for (const name of readdirSync(root)) {
      if (!same(CONFIG_DIRS, name) && !(same(RULE_FILES, name) && !lstatSync(join(root, name)).isFile())) continue;
      mkdirSync(join(root, SET_ASIDE), { recursive: true });
      const [from, to] = [join(root, name), join(root, SET_ASIDE, `${name}-${Date.now()}`)];
      renameSync(from, to);
      moved.push([from, to]);
    }
  } catch (error) {
    for (const [from, to] of moved) {
      try { renameSync(to, from); } catch { /* 放不回去的留在 .navi-set-aside 里 */ }
    }
    throw error;
  }
}

/** 这一轮 agy 读的全部配置：只有 navi 的 MCP 和那道钩子。`antigravity-cli` 里除了设置都是它自己的会话和缓存，留着。 */
function writeOwnConfig(geminiDir: string, scope: AgyScope, mcpServers: Record<string, unknown>): void {
  const config = join(geminiDir, "config");
  rmSync(config, { recursive: true, force: true });
  rmSync(join(geminiDir, "antigravity-cli", "settings.json"), { force: true });
  mkdirSync(config, { recursive: true, mode: 0o700 });
  const write = (name: string, value: unknown) => writeFileSync(join(config, name), `${JSON.stringify(value, null, 2)}\n`, "utf8");
  write("mcp_config.json", { mcpServers });
  write("hooks.json", { "navi-scope": { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCommand(scope), timeout: 10 }] }] } });
  // 它自带的多智能体插件，没有这份文件时默认开着。
  write("config.json", { plugins: { swarm: { enabled: false } } });
}

/** agy 用 `sh -c` 跑它。源码直跑（tsx）时把加载器参数一起带上。 */
function hookCommand(scope: AgyScope): string {
  const source = import.meta.url.endsWith(".ts");
  const entry = fileURLToPath(new URL(source ? "./agy-scope-hook.ts" : "./agy-scope-hook.js", import.meta.url));
  const loader = source ? process.execArgv.filter((arg) => !arg.startsWith("--inspect")) : [];
  return [process.execPath, ...loader, entry, Buffer.from(JSON.stringify(scope)).toString("base64")].map(shq).join(" ");
}
