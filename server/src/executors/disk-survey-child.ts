// disk-survey.ts 起的子进程：stdin 收一份路径，每问出一条就往 stdout 写一行。卡住了由那边杀掉。
import { readFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import type { SurveyInput, SurveyLine } from "./disk-survey.js";
import { tailsInside, type FileId } from "./file-identity.js";

/** 光一个盘符说的是那个盘的当前目录，不是根。 */
const rooted = (path: string) => /^[a-z]:$/i.test(path) ? `${path}/` : path;

const once = <T>(ask: (path: string) => Promise<T>) => {
  const asked = new Map<string, Promise<T>>();
  return (path: string) => {
    if (!asked.has(path)) asked.set(path, ask(path));
    return asked.get(path)!;
  };
};

const real = once(async (path): Promise<string> => {
  try {
    return (await realpath(rooted(path))).replace(/\\/g, "/").replace(/(?<=[^/])\/+$/, "");
  } catch {
    // 还不存在的，解到存在的那一层。
    const at = path.lastIndexOf("/");
    return at > 0 && !/^\/\/[^/]*\/?[^/]*$/.test(path) ? `${await real(path.slice(0, at))}${path.slice(at)}` : path;
  }
});
const statOf = once((path) => stat(rooted(path), { bigint: true }).catch(() => null));
const idOf = async (path: string): Promise<FileId> => {
  const found = await statOf(path);
  return found?.ino ? { dev: found.dev, ino: found.ino } : null;
};

const say = (line: SurveyLine) => process.stdout.write(`${JSON.stringify(line)}\n`);
const { opens, hidden, others } = JSON.parse(readFileSync(0, "utf8")) as SurveyInput;
// 盘符开头的先问：网络上的再多，也占不着本地盘的份。
const localFirst = (paths: string[]) => [...new Set(paths)].sort((a, b) => Number(a.startsWith("//")) - Number(b.startsWith("//")));
for (const path of localFirst([...opens, ...others, ...hidden])) {
  void Promise.all([real(path), statOf(path)]).then(([at, found]) => say({ path, real: at, there: !!found, numbered: !!found?.ino }));
}
for (const open of localFirst(opens)) for (const one of localFirst(hidden)) {
  void (async () => {
    const tails = await Promise.all([one, await real(one)].map((path) => tailsInside(open, path, idOf)));
    say({ open, hidden: one, tails: [...new Set(tails.flat())] });
  })();
}
