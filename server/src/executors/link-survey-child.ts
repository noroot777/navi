// disk-survey.ts 在 macOS / Linux 上起的子进程：stdin 收一份路径，解开一个就往 stdout 写一行。卡住了由那边杀掉。
import { readFileSync } from "node:fs";
import { readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { LinkLine } from "./disk-survey.js";

/** 真实位置，和路上经过的软链接（各自的真实位置）；问不出来是 null。 */
type Landing = { at: string; links: string[] } | null;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "";

/** 一级一级往下解，每一级只问一次。还不存在的解到存在的那一层，指着不存在的地方的软链接照样解开：那地方可能待会儿就有了。 */
const asked = new Map<string, Promise<Landing>>();
const land = (path: string): Promise<Landing> => {
  if (!asked.has(path)) asked.set(path, landOnce(path));
  return asked.get(path)!;
};

async function landOnce(path: string): Promise<Landing> {
  const parent = dirname(path);
  if (parent === path) return { at: await realpath(path), links: [] };
  const up = await land(parent);
  if (!up) return null;
  const at = join(up.at, basename(path));
  let there: string | null = null;
  try {
    there = await realpath(at);
    if (there === at) return { at, links: up.links };
  } catch (error) {
    // 绕成圈的链接、拿文件当目录的，通不到任何东西。
    if (["ELOOP", "ENOTDIR"].includes(codeOf(error))) return { at, links: up.links };
    if (codeOf(error) !== "ENOENT") return null;
  }
  let to: string;
  try {
    to = await readlink(at);
  } catch (error) {
    // 不是软链接：macOS 上登记的大小写可能跟盘上的不一样。
    if (codeOf(error) === "EINVAL") return { at: there ?? at, links: up.links };
    return codeOf(error) === "ENOENT" ? { at, links: up.links } : null;
  }
  let on: Landing = { at: isAbsolute(to) ? "/" : up.at, links: [...up.links, at] };
  for (const name of to.split("/").filter((part) => part && part !== ".")) {
    const next: Landing = name === ".." ? { at: dirname(on.at), links: [] } : await land(join(on.at, name));
    if (!next) return null;
    on = { at: next.at, links: [...on.links, ...next.links] };
  }
  return on;
}

for (const path of JSON.parse(readFileSync(0, "utf8")) as string[]) void (async () => {
  const landing = await land(path).catch(() => null);
  const found = landing && await stat(landing.at).catch(() => null);
  const line: LinkLine = { path, real: landing?.at ?? null, links: landing?.links ?? [], ...(found ? { dir: found.isDirectory() } : {}) };
  process.stdout.write(`${JSON.stringify(line)}\n`);
})();
