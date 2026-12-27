/** 问一个路径是盘上哪一个，三种答复：编号；确实没有；答不上来（盘没接上、主机不通、没权限、联接断了、不给编号）是 null。 */
export type FileId = { dev: bigint; ino: bigint } | "absent" | null;
type IdOf = (path: string) => Promise<FileId>;
/** 一个路径从自己到所在盘（共享）的根，每一层的编号。 */
export type Lineage = { at: string; id: Exclude<FileId, null> }[];

/** 上一级；已经是盘或者共享的根就是 null。 */
export const parentOf = (path: string) => /^(\/\/[^/]+\/[^/]+|[a-z]:)\/.+/i.test(path) ? path.slice(0, path.lastIndexOf("/")) : null;

/**
 * 每一层都问清楚了才给，有一层答不上来就是 null。路径本身不在了没关系，根不在就不行：那是盘没接上，不知道它平时通到哪儿。
 * 从根往下问：主机不通时一个共享只卡住一次。
 */
export async function lineage(path: string, idOf: IdOf): Promise<Lineage | null> {
  const levels: Lineage = [];
  const names: string[] = [];
  for (let at: string | null = path; at; at = parentOf(at)) names.unshift(at);
  for (const at of names) {
    const id = await idOf(at);
    if (!id || (id === "absent" && !levels.length)) return null;
    levels.unshift({ at, id });
  }
  return levels;
}

/**
 * `levels` 说的那个路径套在 `open` 里的话，给出它在里面的那一段。同一个目录在 Windows 上能有好几个名字（`D:\x`、
 * `\\主机\d$\x`、映射盘、换一个共享名），解开真实路径也归不到一处，只有盘上的编号是同一个。
 *
 * 编号只在一个卷里不重样，而有的文件服务器每个共享各报一个卷号。卷号对不上时再核一步：从 `open` 那边走同一段过去，
 * 那里没有，或者是另一个，才算不是一处。
 *
 * 认不出来的一种：隐藏目录登记在另一个共享上，而那个共享的根本身就开在 `open` 里面。根再往上是哪儿，服务器不说。
 */
export async function tailsInside(open: string, levels: Lineage, idOf: IdOf): Promise<string[]> {
  const top = await idOf(open);
  if (!top || top === "absent") return [];
  const [self, ...above] = levels;
  const tails: string[] = [];
  for (const { at, id } of above) {
    if (id === "absent" || id.ino !== top.ino) continue;
    const tail = self!.at.slice(at.length);
    if (id.dev !== top.dev && self!.id !== "absent") {
      const there = await idOf(open + tail);
      if (there === "absent" || (there && there.ino !== self!.id.ino)) continue;
    }
    tails.push(tail);
  }
  return tails;
}
