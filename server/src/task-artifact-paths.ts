import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { expandHome } from "./platform.js";

/**
 * 路径怎么算「同一个目录」：`realpath` 之后再比。macOS 的 `/var`、`/tmp` 都是软链，会话记的 cwd 和
 * git 报的仓库根常常一个带 `/private` 一个不带。目录已经不在了也要能归一（删掉的 worktree 仍要跟
 * 仓库根比）：沿祖先找最近那个还在的，把余下几段接回去。
 *
 * 缓存只活一次查询：软链会被重新指向，worktree 会被验收清理，跨查询留着就会认错目录。
 */
export function pathLens() {
  const canonicals = new Map<string, Promise<string>>();
  const exists = new Map<string, Promise<boolean>>();

  const canonical = (input: string): Promise<string> => {
    const key = resolve(expandHome(input));
    let hit = canonicals.get(key);
    if (!hit) {
      hit = realpath(key).catch(async () => {
        const parent = dirname(key);
        return parent === key ? key : join(await canonical(parent), basename(key));
      });
      canonicals.set(key, hit);
    }
    return hit;
  };

  return {
    /** 归一后的绝对路径（`realpath -m` 语义）。拿来比父子关系、数共同前缀。 */
    canonical,
    async sameDir(a: string | null | undefined, b: string): Promise<boolean> {
      const left = (a ?? "").trim();
      if (!left) return false;
      const [one, two] = await Promise.all([canonical(left), canonical(b)]);
      return one === two;
    },
    /** `child` 是不是 `parent` 自己或它底下的某一层（两边都先归一）。 */
    async underDir(child: string, parent: string): Promise<boolean> {
      const [c, p] = await Promise.all([canonical(child), canonical(parent)]);
      return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
    },
    /** 这个目录现在还在不在。记录下来的工作目录已经没了，是「无从查证」而不是「不是它」。 */
    dirExists(input: string): Promise<boolean> {
      const key = resolve(expandHome(input));
      let hit = exists.get(key);
      if (!hit) {
        hit = stat(key).then((info) => info.isDirectory()).catch(() => false);
        exists.set(key, hit);
      }
      return hit;
    },
  };
}

export type PathLens = ReturnType<typeof pathLens>;
