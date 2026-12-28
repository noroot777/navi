/** 盘上的编号，加上建的和改的时间（纳秒）。 */
export interface Known { dev: bigint; ino: bigint; born: bigint; changed: bigint }
/** 问一个路径是盘上哪一个，三种答复：编号；确实没有；答不上来（盘没接上、主机不通、没权限、联接断了、不给编号）是 null。 */
export type FileId = Known | "absent" | null;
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

const onNetwork = (path: string) => path.startsWith("//");
const SECOND = 1_000_000_000n;
/** 两头报的卷号不一样时，像不像同一个：编号、建的时间、改的时间有一样对得上就算像。 */
const alike = (a: Known, b: Known) => a.ino === b.ino || a.born / SECOND === b.born / SECOND || a.changed / SECOND === b.changed / SECOND;

/**
 * 隐藏目录跟开放的项目是什么关系，三种答复：套在里面（给出它在里面的那一段）；确认不在里面（空的）；**说不准是 null**，
 * 调用方得当成不能开放。`open` 是项目真实位置的那一串，`named`、`placed` 是隐藏目录登记的写法和真实位置的。
 *
 * 同一个目录在 Windows 上能有好几个名字（`D:\x`、`\\主机\d$\x`、映射盘、换一个共享名），解开真实路径也归不到一处，要靠盘上
 * 的编号认。「确认不在里面」得有凭据：
 *  · 隐藏目录在本机的盘上：往上问到了卷的根，一层不缺，哪一层都不是这个项目，就是不在里面。
 *  · 隐藏目录在网络上、项目在本机：不在同一个卷上；或者它那个共享的根就在项目的上面，这样也是一层不缺。
 *  · 两头都在网络上：没有凭据。共享的根再往上是哪儿、里面有没有通到别处的链接，服务器都不说。
 *
 * 「不在同一个卷上」看的是对面报的卷号。对面要是转手开出来的本机目录、又另编了一套号，共享的根还正好开在项目里面，就认不
 * 出来。用户知道并接受这一种（docs/bots.md §1，2026-12-28）。
 */
export async function tailsInside(open: Lineage, { named, placed }: { named: Lineage; placed: Lineage }, idOf: IdOf): Promise<string[] | null> {
  const { at: root, id: top } = open[0]!;
  const far = onNetwork(placed[0]!.at);
  if (top === "absent" || (far && onNetwork(root))) return null;
  const tails = new Set<string>();
  let pinned = false;
  for (const [self, ...above] of [named, placed]) for (const { at, id } of above) {
    if (id === "absent") continue;
    const tail = self!.at.slice(at.length);
    if (id.dev === top.dev) {
      if (id.ino === top.ino) { tails.add(tail); pinned = true; }
      continue;
    }
    // 本机两个不同的卷。
    if (!far && !onNetwork(root)) continue;
    // 有一头在网络上：对面可能另编了一套号。真套在里面的话，从项目那边走同一段过去就是它。
    const there = await idOf(root + tail);
    const same = there === "absent" || self!.id === "absent" ? there === self!.id && alike(top, id) : there && alike(there, self!.id);
    if (!there || same) tails.add(tail);
  }
  const share = placed.at(-1)!.id;
  const nearest = placed.map(({ id }) => id).find((id) => id !== "absent");
  const elsewhere = !!nearest && nearest.dev !== top.dev;
  const above = open.some(({ id }) => id !== "absent" && share !== "absent" && id.dev === share.dev && id.ino === share.ino);
  return !far || pinned || elsewhere || above ? [...tails] : null;
}
