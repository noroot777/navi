// agy（Antigravity CLI）的「只许写一个目录、只许读看得见的」（范围与三层口径见 write-confine.ts）。
//
// 边界是 agy 自己的两层，都由会话级 `--settings` 给，不动用户的配置文件：命令进系统沙箱（macOS sandbox-exec、
// Linux 命名空间；默认什么都看不见，看得见的由规则开），文件工具按同一份 `read_file / write_file` 规则判，没放行的要问人
// = `-p` 下拒。在 1.6.2（macOS）上用真 CLI 逐条试过，几处跟直觉不一样的：
//  · **deny 压过 allow，不看谁更具体**。所以拒读项里包着开口的那几片不能写成规则 —— 它们本来就看不见，不写也读不到；
//    只有「落在开口里、自己又包着家目录」的表达不了，直接拒跑。
//  · **`command(...)` 的放行让命令直接出沙箱**，加 `unsandboxed(*)` 的 deny 也压不住；`read_url` 的放行会给沙箱开网，
//    同样压不住。用户在 agy 里存过的放行会并进来（shared / project 两档），所以起跑前读那几份文件，有能放宽范围的就拒跑。
//  · 沙箱默认放开临时目录和用户缓存目录，读写都行：点名拒掉。
//  · 文件工具默认读得到 agy 存的别的会话（`brain`）：点名拒掉。
//  · agy 会从工作目录的 `.agents` 等几个目录加载钩子、MCP、插件，**在沙箱外执行，没标信任的目录也照样加载**；`AGENTS.md`
//    是软链接时会把指着的文件读进提示词。所以这几项 Bot 不能写，起跑前还要把别的执行器期间留下的挪走。
// `.agents` 里只放 Navi 的那一道钩子（agy-scope-gate.ts：为什么要它）。
import { mkdirSync, lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { realPath, within, type AgyScope } from "./agy-scope-gate.js";
import { shq } from "./spawn.js";
import { readScope, type WriteConfinement } from "./write-confine.js";

/** agy 认的几个配置目录名（docs/customization-discovery），加上能带环境变量的 `.gemini`。 */
const CONFIG_DIRS = [".agents", ".agent", "_agents", "_agent", ".gemini"];
const RULE_FILES = ["AGENTS.md", "GEMINI.md"];
/** 从家目录里挪走的东西放这儿，不删。 */
const SET_ASIDE = ".navi-set-aside";
/** agy 自己存会话的地方（`~/.gemini/antigravity-cli` 下）。 */
const AGY_SESSIONS = ["brain", "conversations", "conversation_summaries.db", "implicit", "history.jsonl", "log", "media_cas"];

export interface AgyConfineOpts {
  confine: WriteConfinement;
  withoutNaviMcp?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
}

/** 替换 agy 的固定参数。这一轮保证不了只读就抛，原因原样给用户。 */
export function agyConfinedArgs(opts: AgyConfineOpts): string[] {
  if ((opts.platform ?? process.platform) === "win32") throw new Error("agy 的只读沙箱还没在 Windows 上验证过，请换成 claude 或 codex");
  const home = opts.env?.HOME || homedir();
  // 先挪走再拼规则：规则会解开软链接，留着的 `AGENTS.md → 别处` 会把别处写进名单。
  setAsideStrays(opts.confine.writeRoot);
  const { settings, scope } = agyConfinedSettings(opts.confine, home, !opts.withoutNaviMcp);
  const widened = wideningGrants(home, scope);
  if (widened.length) {
    throw new Error(`agy 里存过的放行会让它越出只读范围：${widened.join("、")}。在 agy 里用 /permissions 删掉再试，或者换一个执行器`);
  }
  writeScopeHook(scope);
  return [
    "--output-format", "stream-json", "--sandbox",
    // 不接共享的常驻服务：那个进程带的是它自己起来时的环境，回合身份到不了 navi MCP。
    "--no-server",
    "--settings", JSON.stringify(settings),
    "--add-dir", opts.confine.writeRoot,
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
/** 规则语法里有别的意思的字符：写进去匹配的就不是这个路径了。 */
const unwritable = (path: string) => /[*?[\]{}()\n]/.test(path);

export function agyConfinedSettings(confine: WriteConfinement, home: string, navi: boolean): { settings: Record<string, unknown>; scope: AgyScope } {
  const { root, dirs, files, denied } = readScope(confine);
  const opens = [root, ...dirs, ...files];
  // 包不包含按解开软链接之后的比：临时目录一处写 /var、一处写 /private/var。
  const holds = (outer: string, inner: string) => within(realPath(outer), realPath(inner));
  const holdsOpening = (path: string) => opens.some((open) => holds(path, open));
  const inOpening = (path: string) => opens.some((open) => holds(open, path));

  const hidden = denied.filter((path) => {
    if (inOpening(path) && holds(path, root)) {
      throw new Error(`看得见的项目里包着 Navi 自己的数据（${path}），agy 的规则没法只挡住这一块，请换成 claude 或 codex`);
    }
    if (!inOpening(path) && holdsOpening(path)) return false;
    // 用户目录下的本来就看不见，规则写不出来也不要紧；别处的（开口里、系统目录里）必须写得出来。
    return !(unwritable(path) && holds(home, path) && !inOpening(path));
  });
  const caches = [join(home, "Library", "Caches"), join(home, ".cache")].filter((path) => !holdsOpening(path));
  const sessions = AGY_SESSIONS.map((name) => join(home, ".gemini", "antigravity-cli", name));
  const locked = [...CONFIG_DIRS, ...RULE_FILES].map((name) => join(root, name));
  const noWrite = [...locked, ...dirs, ...files, "/tmp", "/private/tmp", "/private/var/folders", tmpdir()]
    .filter((path) => !holds(path, root));

  const rule = (action: string, paths: readonly string[]) => [...new Set(paths.flatMap(spellings))].map((path) => {
    if (unwritable(path)) throw new Error(`路径里有 agy 规则写不了的字符，没法保证只读：${path}`);
    return `${action}(${path})`;
  });
  return {
    settings: {
      enableTerminalSandbox: true,
      toolPermission: "proceed-in-sandbox",
      // 空串 = 默认模式。用户平时开着 auto 的话，出沙箱的命令、项目外的编辑会由 agy 自己判断放行。
      agentMode: "",
      // 有些机器上没标信任的目录不加载钩子。
      trustedWorkspaces: [root],
      permissions: {
        allow: [...rule("read_file", opens), ...rule("write_file", [root]), ...(navi ? ["mcp(navi/*)"] : [])],
        ask: [],
        deny: [...rule("write_file", noWrite), ...rule("read_file", [...hidden, ...caches, ...sessions])],
      },
    },
    scope: {
      root,
      // 文件工具要读它自己的 MCP 说明才调得了工具。
      open: [...dirs, ...files, ...["mcp", "builtin"].map((name) => join(home, ".gemini", "antigravity-cli", name))],
      denied: hidden.filter(inOpening), locked, navi,
    },
  };
}

/** 读一份 JSON；没有这个文件给 null，读不懂就抛（说不清里面放行了什么）。 */
function readJson(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return JSON.parse(text.replace(/^﻿/, "")) as unknown;
  } catch {
    throw new Error(`读不懂 agy 的配置 ${file}，没法确认它放行了什么`);
  }
}

/** 一份配置里所有 `allow` 名单（各档嵌套得不一样，按键名找）。 */
function allowRules(value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap(allowRules);
  return Object.entries(value).flatMap(([key, item]) =>
    key === "allow" && Array.isArray(item) ? item.filter((rule): rule is string => typeof rule === "string") : allowRules(item));
}

/** agy 会并进这一轮的放行里，能放宽范围的那些。 */
export function wideningGrants(home: string, scope: AgyScope): string[] {
  const config = join(home, ".gemini", "config");
  let projects: string[] = [];
  try {
    projects = readdirSync(join(config, "projects")).filter((name) => name.endsWith(".json"));
  } catch { /* 没建过项目 */ }
  const files = [
    join(home, ".gemini", "antigravity-cli", "settings.json"), join(config, "config.json"),
    // 家目录不是用户在 agy 里建过的项目，落在默认项目上；自己建过、把它包在里面的也算。
    ...projects.map((name) => join(config, "projects", name))
      .filter((file) => file.endsWith("default-cli-project.json") || projectHolds(readJson(file), scope.root)),
  ];
  return [...new Set(files.flatMap((file) => allowRules(readJson(file))))].filter((grant) => {
    const [, action, target] = /^(\w+)\((.*)\)$/s.exec(grant) ?? [];
    if (action === "mcp") return false; // 别家的 MCP 由钩子拦；它们不经过这里的文件范围
    if (!target?.startsWith("/")) return true;
    if (action === "write_file") return !within(scope.root, target);
    return action !== "read_file" || ![scope.root, ...scope.open].some((open) => within(open, target));
  });
}

function projectHolds(value: unknown, root: string): boolean {
  if (typeof value === "string") {
    if (!value.startsWith("file://")) return false;
    try { return within(fileURLToPath(value), root); } catch { return false; }
  }
  return !!value && typeof value === "object" && Object.values(value).some((item) => projectHolds(item, root));
}

/** 家目录里 agy 会加载、又不是 Navi 那道钩子的，挪进 `.navi-set-aside`。 */
function setAsideStrays(root: string): void {
  const agents = join(root, CONFIG_DIRS[0]);
  const ours = () => {
    try {
      return lstatSync(agents).isDirectory() && readdirSync(agents).every((name) => name === "hooks.json" && lstatSync(join(agents, name)).isFile());
    } catch { return false; }
  };
  // 名字不分大小写地比：macOS 上 `.AGENTS` 就是 `.agents`。
  const same = (names: readonly string[], name: string) => names.some((one) => one.toLowerCase() === name.toLowerCase());
  for (const name of readdirSync(root)) {
    const stray = same(CONFIG_DIRS, name) ? !(name === CONFIG_DIRS[0] && ours()) : same(RULE_FILES, name) && !lstatSync(join(root, name)).isFile();
    if (!stray) continue;
    mkdirSync(join(root, SET_ASIDE), { recursive: true });
    renameSync(join(root, name), join(root, SET_ASIDE, `${name}-${Date.now()}`));
  }
}

function writeScopeHook(scope: AgyScope): void {
  const hooks = `${JSON.stringify({ "navi-scope": { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCommand(scope), timeout: 10 }] }] } }, null, 2)}\n`;
  const agents = join(scope.root, CONFIG_DIRS[0]);
  mkdirSync(agents, { recursive: true });
  const file = join(agents, "hooks.json");
  try {
    if (readFileSync(file, "utf8") === hooks) return;
  } catch { /* 还没写过 */ }
  const draft = join(scope.root, `.navi-hooks-${process.pid}.tmp`);
  writeFileSync(draft, hooks, "utf8");
  renameSync(draft, file);
}

/** agy 用 `sh -c` 跑它。源码直跑（tsx）时把加载器参数一起带上。 */
function hookCommand(scope: AgyScope): string {
  const source = import.meta.url.endsWith(".ts");
  const entry = fileURLToPath(new URL(source ? "./agy-scope-hook.ts" : "./agy-scope-hook.js", import.meta.url));
  const loader = source ? process.execArgv.filter((arg) => !arg.startsWith("--inspect")) : [];
  return [process.execPath, ...loader, entry, Buffer.from(JSON.stringify(scope)).toString("base64")].map(shq).join(" ");
}
