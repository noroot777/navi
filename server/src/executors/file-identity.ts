/** 目录在盘上的编号；读不到、文件系统不给是 null。 */
export type FileId = { dev: bigint; ino: bigint } | null;

const parentOf = (path: string) => /^(\/\/[^/]+\/[^/]+|[a-z]:)\/.+/i.test(path) ? path.slice(0, path.lastIndexOf("/")) : null;

/**
 * `path` 套在 `open` 里的话，给出它在里面的那一段。同一个目录在 Windows 上能有好几个名字（`D:\x`、`\\主机\d$\x`、映射盘、
 * 换一个共享名），解开真实路径也归不到一处，只有盘上的编号是同一个。
 *
 * 编号只在一个卷里不重样，而有的文件服务器每个共享各报一个卷号。卷号对不上时再核一步：从 `open` 那边走同一段过去，到的
 * 也是编号相同的那一个，才算。
 */
export async function tailsInside(open: string, path: string, idOf: (path: string) => Promise<FileId>): Promise<string[]> {
  const top = await idOf(open);
  if (!top) return [];
  const tails: string[] = [];
  for (let at = parentOf(path); at; at = parentOf(at)) {
    const id = await idOf(at);
    if (id?.ino !== top.ino) continue;
    const tail = path.slice(at.length);
    if (id.dev === top.dev) { tails.push(tail); continue; }
    const [here, there] = await Promise.all([idOf(path), idOf(open + tail)]);
    if (here && here.ino === there?.ino) tails.push(tail);
  }
  return tails;
}
