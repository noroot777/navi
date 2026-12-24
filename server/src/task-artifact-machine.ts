import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

// 被忽略的目录里，哪些是**机器自己留下的**：依赖、缓存、编译中间物、浏览器配置。里面塞满图标、
// 图片和 html，时间也都对得上，但没有一样是任务做出来给人看的。
//
// 能按名字认的按名字认；名字靠不住的（构建目录、浏览器 profile 叫什么全凭起它的人）看目录里的
// 标志。只用在扫文件系统那一档：git 认识的路径自带归属，提交进 `coverage/` 的报告照样要列。

const SKIP_DIRS = new Set([
  "node_modules", "bower_components", "__pycache__", "site-packages",
  "Pods", "DerivedData", "elm-stuff", "coverage", "venv", "env",
]);

/** 应用包、Xcode 中间物：在文件系统里是目录，对人来说是一个文件。 */
const PACKAGE_DIR = /\.(app|appex|framework|xcarchive|dSYM|noindex)$/;

/**
 * 点开头的一律绕开：工具的缓存、配置、缩略图，以及别的任务的隔离工作区（`.worktrees`、`.claude`）。
 * 不带点的虚拟环境只认 `venv` 和跟着版本号的 `venv3.11`，`venv-report/` 是正经目录。
 */
const skipsDir = (name: string) =>
  name.startsWith(".") || SKIP_DIRS.has(name) || PACKAGE_DIR.test(name) || /^venv[\d._]*$/.test(name);

/** 一条目录路径里有没有要整棵绕开的。文件名不吃这条规则（`coverage.png` 是一张图），传它的目录。 */
export const skipsDirPath = (rel: string) => rel.split("/").some((name) => name !== "." && name !== "" && skipsDir(name));

/** 打包器给脚本起的名字：`index-DWhcOdT5.js`、`main.3f2a91bc.js`。纯数字的是日期，不算。 */
const HASHED_ASSET = /[-.](?=[\w-]*[A-Z\d])(?=[\w-]*[A-Za-z])[\w-]{8,}\.(js|css)$/;

const namesIn = (dir: string) => readdir(dir).catch(() => [] as string[]);

const isBrowserProfile = (names: ReadonlySet<string>) => names.has("Local State") && names.has("Default");

/** 前端打包出来的整站：入口页旁边是带指纹的脚本。单独打开那张入口页是空白的，图标是源码里的副本。 */
async function isWebBundle(absDir: string, names: ReadonlySet<string>): Promise<boolean> {
  if (!names.has("index.html")) return false;
  if (names.has("_next") || names.has("_expo") || names.has("_astro")) return true;
  const nested = await Promise.all(
    [["assets"], ["static", "js"]].filter(([top]) => names.has(top!)).map((parts) => namesIn(join(absDir, ...parts))),
  );
  return nested.flat().some((name) => HASHED_ASSET.test(name));
}

/**
 * 看目录里的标志认机器目录。工作区根自己只问是不是浏览器 profile：任务就是在做一个站点时，
 * 根目录长得像打包产物也不能整个不要。
 */
export function machineDirs(rootPath: string) {
  const cache = new Map<string, Promise<boolean>>();

  const check = (rel: string, known?: readonly string[]): Promise<boolean> => {
    let hit = cache.get(rel);
    if (!hit) {
      hit = (async () => {
        const dir = join(rootPath, rel);
        const names = new Set(known ?? await namesIn(dir));
        if (isBrowserProfile(names)) return true;
        return rel !== "" && (names.has("Intermediates.noindex") || await isWebBundle(dir, names));
      })();
      cache.set(rel, hit);
    }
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
