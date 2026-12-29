import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SAVED_DISK, SAVED_WORKSPACE } from "@navi/shared/delivered-path";
import { LINE_SUFFIX, markdownFileRefs } from "@navi/shared/markdown-file-refs";
import { kindOf } from "./artifact-kind.js";
import { fileDigest } from "./file-digest.js";
import { pathLens } from "./path-lens.js";
import { expandHome, isInsidePath } from "./platform.js";
import { HANDOFF_FILE, writtenPath } from "./reply-files.js";

// 存一份成品：主文件，加上它引用到的——网页的样式、脚本、图片，文档里链到、贴出来的文件。少了它们，存下的那一份打开
// 就是残的。
//
// 一份分三处放，互不相交：工作区里的（照原来的相对位置）、外面的（按完整路径）、下面这张表。
//
// 文档里的位置写法很多（相对、绝对、`~/`、`file://`、按仓库根写），每一处指的是存下的哪个文件，在这里存的时候就记成
// 表（`LINKS`），打开时照表换（web 的 markdownSavedRefs.ts）。链接和行内代码各一张：同样的字，一个从文档所在的目录
// 算起，一个从根目录算起，指的可以是两个文件。表里没有的就不是链接：不留给后面去猜，也就不会打开原来那个目录里、
// 后来改过的或者碰巧同名的文件。

/** 一个文件：在磁盘哪儿，存下来叫什么（posix 分隔符）。 */
export type Place = { abs: string; rel: string };

/** 从哪儿取。老任务的来自提交，不在磁盘上。`size` 没有这个文件是 null，有却不能取、读不了就抛。 */
export type Source = { size(file: Place): Promise<number | null>; take(file: Place, dest: string): Promise<void> };

/** 连同引用到的文件一起算的 `print`；文件太大算不全的是 null。`partial` = 有该存的没存下。 */
export type Copied = { print: string | null; partial: boolean };

/** 一份文档里写到的本机文件：原样的写法 → 存下的哪个文件。`href` 是链接和图片，`code` 是行内代码。 */
export type SavedLinks = { href: Record<string, string>; code: Record<string, string> };

const LINKS = "links.json";

const MAX_FILES = 2000;
const MAX_BYTES = 500 * 1024 * 1024;
const MAX_READ = 64 * 1024 * 1024;
const MAX_SCAN = 4 * 1024 * 1024;
const DOCUMENT = /\.(?:md|markdown)$/i;
const SCANNED = /\.(?:html?|css|svg|m?js)$/i;
const ASSET = /\.(?:css|m?js|json|woff2?|ttf|otf|csv|txt|vtt|srt|xml|wasm)$/i;

/** 存下来放在哪儿。`root` 是空串 = 本来就在外面。 */
export function placeOf(abs: string, root: string): Place {
  if (root && abs !== root && isInsidePath(root, abs, sep)) return { abs, rel: `${SAVED_WORKSPACE}/${relative(root, abs).split(sep).join("/")}` };
  return { abs, rel: `${SAVED_DISK}/${abs.split(sep).join("/").replace(/^([A-Za-z]):/, "$1").replace(/^\/+/, "")}` };
}

const inside = (path: string) => {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") { if (!parts.pop()) return null; } else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/") || null;
};
const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");

/** 网页、样式、脚本里像文件引用的那些：引号、尖括号里的一整段，和两头都断开的一串。不分写法，在不在由来源答。 */
function pageRefs(text: string): Set<string> {
  const found = new Set<string>();
  for (const pattern of [/(?<=["'`<])[^"'`<>\n]{1,400}(?=["'`>])/g, /[^\s"'`()<>=,\\]+/g]) {
    for (const [token] of text.matchAll(pattern)) {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(token)) continue;
      let path = token.trim().replace(/[?#].*$/, "");
      try { path = decodeURIComponent(path); } catch { /* 本来就不是编码过的 */ }
      if (extname(path) && (kindOf(path) || ASSET.test(path))) found.add(path);
    }
  }
  return found;
}

/**
 * 网页里的写法可能指的几个位置，近的在前：`/assets/x.js` 的根是哪一层，看哪一层真有它；脚本里的相对路径按页面算。
 * 网页自己按相对位置取，所以存下来之后相对位置也得一样。
 */
function pagePlaces(ref: string, from: Place, page: Place, root: string): Place[] {
  const at = (dir: Place, path: string) => {
    const place = placeOf(resolve(dir.abs, path), root);
    return inside(`${dir.rel}/${path}`) === place.rel ? [place] : [];
  };
  const dirOf = (file: Place) => ({ abs: dirname(file.abs), rel: parentOf(file.rel) });
  if (!ref.startsWith("/")) return [from, page].flatMap((file) => at(dirOf(file), ref));
  const dirs = [dirOf(from)];
  while (dirs.at(-1)!.rel.includes("/")) dirs.push(dirOf(dirs.at(-1)!));
  // 磁盘根不是网站根：页面数据里写着的 `/Users/…/成片.mp4` 网页取不到，不算它引用的。
  return dirs.filter(({ rel }) => rel !== SAVED_DISK).flatMap((dir) => at(dir, `.${ref}`));
}

/** 文档里提到的本机文件：`written` 原样是什么，记在哪张表，可能在哪几个位置。链接按文档那一层算，行内代码先按根目录算。 */
async function documentRefs(text: string, from: Place, root: string): Promise<{ written: string; table: keyof SavedLinks; places: Place[] }[]> {
  const { canonical } = pathLens();
  return Promise.all(markdownFileRefs(text).map(async (ref) => {
    const path = expandHome(writtenPath(ref)?.replace(LINE_SUFFIX, ""));
    const wanted = path && !/^(?:~|\\\\)/.test(path) && !basename(path).startsWith(".")
      && (ref.kind !== "code" || kindOf(path) || HANDOFF_FILE.test(path)); // 随口提到的源码、配置不算附件，给了链接的算
    const bases = !wanted ? [] : isAbsolute(path) || ref.kind !== "code" || !root ? [dirname(from.abs)] : [root, dirname(from.abs)];
    return { written: ref.target, table: ref.kind === "code" ? "code" : "href", places: await Promise.all(bases.map(async (base) => placeOf(await canonical(resolve(base, path)), root))) };
  }));
}

/** 存到 `dest`；`null` = 不存，只算指纹。 */
export async function copyWithRefs(source: Source, main: Place, root: string, dest: string | null): Promise<Copied> {
  const taken = new Set<string>();
  const queue: Place[] = [];
  const links: Record<string, SavedLinks> = {};
  const print = createHash("sha256");
  const fileOf = ({ abs, rel }: Place) => (dest ? join(dest, rel) : abs);
  let whole = true;
  let partial = false;
  let bytes = 0;
  const take = async (place: Place) => {
    if (dest) {
      await mkdir(dirname(fileOf(place)), { recursive: true });
      await source.take(place, fileOf(place));
    }
    taken.add(place.rel);
    queue.push(place);
    const digest = await fileDigest(fileOf(place));
    whole &&= !!digest;
    print.update(`${place.rel}\0${digest}\0`);
  };
  /** 这几个位置里头一个真有的；存不下的算没有。 */
  const first = async (places: Place[]) => {
    for (const place of places) {
      if (taken.has(place.rel)) return place;
      try {
        const size = await source.size(place);
        if (size === null) continue;
        if (taken.size < MAX_FILES && bytes + size <= MAX_BYTES) {
          await take(place);
          bytes += size;
          return place;
        }
      } catch { /* 有，但是不能取、读不了 */ }
      partial = true;
      return null;
    }
    return null;
  };
  await take(main);
  for (let from = queue.shift(); from; from = queue.shift()) {
    const document = DOCUMENT.test(from.rel);
    if (!document && !SCANNED.test(from.rel)) continue;
    if ((await stat(fileOf(from))).size > MAX_READ) { partial = true; continue; }
    // 内嵌在正文里的图不是引用，却能占到几十兆。
    const text = (await readFile(fileOf(from), "utf8")).replace(/data:[^"'()\s]{200,}/g, "");
    if (text.length > MAX_SCAN) { partial = true; continue; }
    if (!document) {
      for (const ref of pageRefs(text)) await first(pagePlaces(ref, from, main, root));
      continue;
    }
    const saved = links[from.rel] = { href: {}, code: {} } as SavedLinks;
    for (const { written, table, places } of await documentRefs(text, from, root)) {
      // 附录里的图要存，附录再提到的别的文档不存：文档互相提来提去，一路跟下去就是整个文档库。
      const place = await first(from === main ? places : places.filter(({ rel }) => taken.has(rel) || !DOCUMENT.test(rel)));
      if (place) saved[table][written] = place.rel;
    }
  }
  if (dest) await writeFile(join(dest, LINKS), JSON.stringify(links));
  return { print: whole && !partial ? print.digest("hex") : null, partial };
}

/** 存下的这份文档里，每一处写法指的是存下的哪个文件；不是文档是 null。表读不了就抛：不能说成一处都没存。 */
export async function savedLinks(dir: string, rel: string): Promise<SavedLinks | null> {
  if (!DOCUMENT.test(rel)) return null;
  const links = JSON.parse(await readFile(join(dir, LINKS), "utf8")) as Record<string, SavedLinks>;
  return links[rel] ?? { href: {}, code: {} };
}
