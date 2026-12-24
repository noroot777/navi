import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

// 被忽略的目录里，哪些是**机器自己留下的**：依赖、缓存、编译中间物、浏览器配置。里面塞满图标、
// 图片和 html，时间也都对得上，但没有一样是任务做出来给人看的。
//
// 整棵绕开的代价是里面的东西从清单上消失、一句话都没有，所以只在来源确凿时才绕：要么是工具专用的
// 目录名，要么是只有那个工具才会留下的标志。看着像而已的一律留着——多列一个图标，好过丢一份成品。
//
// 只用在扫文件系统那一档：git 认识的路径自带归属，提交进 `coverage/` 的报告照样要列。

const SKIP_DIRS = new Set([
  "node_modules", "bower_components", ".yarn", ".pnpm-store",
  "__pycache__", "site-packages", ".tox", ".mypy_cache", ".pytest_cache",
  ".cache", ".parcel-cache", ".turbo", ".next", ".nuxt", ".svelte-kit", ".angular", ".astro", ".expo",
  ".gradle", ".m2", "Pods", "DerivedData", ".stack-work", "elm-stuff", ".bundle", ".dart_tool",
  ".git", ".terraform", ".idea", ".vscode", "coverage", ".nyc_output", ".thumbnails", ".hyperframes",
  // 别的任务的隔离工作区，以及 agent 自己的配置。
  ".worktrees", ".claude",
]);

const skipsDir = (name: string) => SKIP_DIRS.has(name) || name.endsWith(".noindex");

/** 一条目录路径里有没有要整棵绕开的。文件名不吃这条规则（`coverage.png` 是一张图），传它的目录。 */
export const skipsDirPath = (rel: string) => rel.split("/").some(skipsDir);

const namesIn = (dir: string) => readdir(dir).catch(() => [] as string[]);

/** Python 虚拟环境：名字随人起（`env`、`venv3.11`），只认它自己留下的配置。 */
const isVirtualEnv = (names: ReadonlySet<string>) => names.has("pyvenv.cfg");

const isBrowserProfile = (names: ReadonlySet<string>) => names.has("Local State") && names.has("Default");

/** macOS / iOS 的包：后缀之外还得有包的清单，光叫 `demo.app` 的普通目录不算。 */
const isApplePackage = (name: string, names: ReadonlySet<string>) =>
  /\.(app|appex|framework|xcarchive|xctest|dSYM)$/.test(name) && (names.has("Info.plist") || names.has("Contents"));

const BUNDLERS = [
  "vite", "webpack", "rollup", "parcel", "esbuild", "@rspack/core", "@rsbuild/core",
  "react-scripts", "@vue/cli-service", "@angular/cli", "next", "astro", "expo",
];
/** 打包器给脚本起的名字：`index-DWhcOdT5.js`、`main.3f2a91bc.js`。 */
const HASHED_ASSET = /[-.](?=[\w-]*[A-Z\d])(?=[\w-]*[A-Za-z])[\w-]{8,}\.(js|css)$/;

/**
 * 前端打包出来的整站：单独打开那张入口页是空白的，图标是源码里的副本。
 *
 * 三样都要对上：是打包器默认的输出目录、紧挨着声明了打包器的 `package.json`、里面有打包后的脚本。
 * 光看脚本名不行——手写的 `app-MyScript2026.js` 跟带指纹的长得一样。
 */
async function isWebBundle(absDir: string, names: ReadonlySet<string>): Promise<boolean> {
  if (!names.has("index.html") || !["dist", "build", "out"].includes(basename(absDir))) return false;
  const declared = await readFile(join(dirname(absDir), "package.json"), "utf8")
    .then((text) => {
      const { dependencies, devDependencies } = JSON.parse(text) as Record<string, Record<string, string> | undefined>;
      return BUNDLERS.some((name) => dependencies?.[name] || devDependencies?.[name]);
    })
    .catch(() => false);
  if (!declared) return false;
  if (names.has("_next") || names.has("_expo") || names.has("_astro")) return true;
  const scripts = (await Promise.all([["assets"], ["static", "js"]].map((parts) => namesIn(join(absDir, ...parts))))).flat();
  return scripts.some((name) => HASHED_ASSET.test(name));
}

/** 看目录里的标志认机器目录。工作区根自己只问是不是浏览器 profile，任务要做的站点或应用不能整个不要。 */
export function machineDirs(rootPath: string) {
  const cache = new Map<string, Promise<boolean>>();

  const inspect = async (rel: string, known?: readonly string[]): Promise<boolean> => {
    const dir = join(rootPath, rel);
    const names = new Set(known ?? await namesIn(dir));
    if (isBrowserProfile(names)) return true;
    if (!rel) return false;
    // Xcode 的构建输出跟中间物并排放。只绕开它俩，同一层里别的东西照看。
    if (basename(rel) === "Products" && (await namesIn(dirname(dir))).includes("Intermediates.noindex")) return true;
    return isVirtualEnv(names) || isApplePackage(basename(rel), names) || isWebBundle(dir, names);
  };
  const check = (rel: string, known?: readonly string[]): Promise<boolean> => {
    const hit = cache.get(rel) ?? inspect(rel, known);
    cache.set(rel, hit);
    return hit;
  };

  return {
    /** 这个目录自己是不是。`names` 是已经读到的目录内容，省一次读。 */
    is: check,
    /** 它自己或任何一层上级是不是：忽略规则可以让 git 直接交出 profile 深处的一条路径。 */
    async covers(relDir: string): Promise<boolean> {
      for (let dir = relDir === "." ? "" : relDir; ; dir = dirname(dir)) {
        if (dir === ".") dir = "";
        if (await check(dir)) return true;
        if (!dir) return false;
      }
    },
  };
}

export type MachineDirs = ReturnType<typeof machineDirs>;
