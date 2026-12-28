// disk-survey.ts 起的子进程：stdin 收一份路径，每问出一条就往 stdout 写一行。卡住了由那边杀掉；核不清的不说，那边按没核清算。
import { readFileSync } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import type { SurveyInput, SurveyLine } from "./disk-survey.js";
import { lineage, parentOf, tailsInside, type FileId, type Lineage } from "./file-identity.js";

/** 光一个盘符说的是那个盘的当前目录，不是根。 */
const rooted = (path: string) => /^[a-z]:$/i.test(path) ? `${path}/` : path;
/** 所在的盘或者共享的根。 */
const siteRoot = (path: string) => /^(\/\/[^/]+\/[^/]+|[a-z]:)/i.exec(path)?.[0] ?? path;
const isDrive = (path: string) => /^[a-z]:/i.test(path);

const once = <T>(ask: (path: string) => Promise<T>) => {
  const asked = new Map<string, Promise<T>>();
  return (path: string) => {
    if (!asked.has(path)) asked.set(path, ask(path));
    return asked.get(path)!;
  };
};

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const statOf = once(async (path) => {
  try {
    return await stat(rooted(path), { bigint: true });
  } catch (error) {
    if (!missing(error)) return null;
    // 名字还在、只是通不到东西（联接指着没接上的盘）的，不算没有。
    return lstat(rooted(path)).then(() => null, (gone) => missing(gone) ? "absent" as const : null);
  }
});
/** 真实位置；问不出来是 null。还不存在的，解到存在的那一层。 */
const real = once(async (path): Promise<string | null> => {
  try {
    return (await realpath(rooted(path))).replace(/\\/g, "/").replace(/(?<=[^/])\/+$/, "");
  } catch {
    const up = await statOf(path) === "absent" ? parentOf(path) : null;
    const at = up && await real(up);
    return at ? at + path.slice(up.length) : null;
  }
});
const idOf = async (path: string): Promise<FileId> => {
  const found = await statOf(path);
  if (!found || found === "absent") return found;
  // 本机的盘不给编号（FAT 的根就是 0）也算答了：它换哪个名字问都是 0，不会是有编号的那一个。网络上的换个协议可能就有了。
  if (!found.ino && !(isDrive(path) && isDrive(await real(path) ?? ""))) return null;
  return { dev: found.dev, ino: found.ino, born: found.birthtimeNs, changed: found.mtimeNs };
};

const say = (line: SurveyLine) => process.stdout.write(`${JSON.stringify(line)}\n`);
const { opens, hidden, others } = JSON.parse(readFileSync(0, "utf8")) as SurveyInput;
// 盘符开头的先问：网络上的再多，也占不着本地盘的份。
const localFirst = (paths: string[]) => [...new Set(paths)].sort((a, b) => Number(a.startsWith("//")) - Number(b.startsWith("//")));
for (const path of localFirst([...opens, ...others])) void (async () => {
  const found = await statOf(path);
  const there = !!found && found !== "absent";
  say({ path, real: await real(path), there, numbered: there && !!found.ino, dir: there && found.isDirectory() });
})();
/** 拒读写在哪一层（DiskSurvey.edge）。 */
const edgeOf = (levels: Lineage) => levels.findLast(({ id }) => id === "absent")?.at ?? levels[0]!.at;
/** `path` 解开之后的那一层；问不出来就是它自己。 */
const edgeAt = async (path: string) => {
  const levels = await lineage(await real(path) ?? path, idOf);
  return levels ? edgeOf(levels) : path;
};
/** 项目真实位置的那一串；上面有哪层问不出来，就只有它自己。 */
const placeOf = once(async (open): Promise<Lineage | null> => {
  const at = await real(open);
  const id = at && await idOf(at);
  return id ? await lineage(at, idOf) ?? [{ at, id }] : null;
});
for (const one of localFirst(hidden)) void (async () => {
  const named = await lineage(one, idOf);
  // 盘或共享的根都没答，就不再问它的真实位置：主机不通时一个共享只卡住一次。
  const at = named || await statOf(siteRoot(one)) ? await real(one) : null;
  // 跟项目的关系也许核不清，可在网络上是清楚的：系统沙箱用不着写它。
  if (at && !isDrive(at)) say({ path: one, real: at, there: true, numbered: true, edge: at });
  const placed = named && at ? await lineage(at, idOf) : null;
  if (!named || !at || !placed) return;
  say({ path: one, real: at, there: true, numbered: true, edge: edgeOf(placed) });
  for (const open of opens) void (async () => {
    const place = await placeOf(open);
    if (!place) return;
    const tails = await tailsInside(place, { named, placed }, idOf);
    const root = place[0]!.at;
    say({ open, hidden: one, tails, inside: isDrive(root) ? await Promise.all((tails ?? []).map((tail) => edgeAt(root + tail))) : [] });
  })();
})();
