import { execFileText as exec } from "./exec.js";
import type { CommitEvidence } from "./task-artifact-scope.js";

// 「这条路径它改过」不等于「磁盘上这份是它那一版」，而面板点开的是磁盘上这份。这里拿 blob 核：
//   - 任务分支（或验收时冻结的那一版）里的 blob 跟磁盘上这份一不一样；
//   - 运行区间里那几次提交，哪一次落下的 blob 就是磁盘上这份。不按日期推「最晚那次」：合并提交
//     默认不列路径，提交日期也可以回拨。
// 磁盘上这份用 `hash-object` 算，会按 `.gitattributes` 做同样的换行处理，内容一样就一定相等。

/** `unknown` = 读不出来（转换过滤器起不来、文件名带换行）。不等于一致，也不等于不一致，要一路带到界面上。 */
export type BranchVersionCheck = "match" | "mismatch" | "unknown";

/** 一次 cat-file / hash-object 最多核这么多条；批量失败时退回逐条核，挑出读不出来的那几条。 */
const BATCH = 256;

/** 带换行的路径塞不进逐行协议。 */
const lineSafe = (path: string) => !/[\r\n]/.test(path);

/** 磁盘上这些文件各自的 blob，读不出来的没有这一项。一个坏文件会让整批失败，那时逐条再算。 */
async function diskBlobs(rootPath: string, paths: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const hash = async (batch: readonly string[]) => {
    const { stdout } = await exec("git", ["--no-optional-locks", "-C", rootPath, "hash-object", "--stdin-paths"], {
      input: batch.map((path) => `${path}\n`).join(""),
      maxBuffer: 16 * 1024 * 1024,
    });
    const ids = stdout.split("\n");
    batch.forEach((path, index) => {
      const id = ids[index]?.trim();
      if (id) out.set(path, id);
    });
  };
  const safe = paths.filter(lineSafe);
  for (let at = 0; at < safe.length; at += BATCH) {
    const batch = safe.slice(at, at + BATCH);
    try {
      await hash(batch);
    } catch {
      for (const path of batch) await hash([path]).catch(() => {});
    }
  }
  return out;
}

/**
 * `<提交或分支>:<仓库内路径>` 这些对象各自的 blob（不是文件、不存在的就是 null）。整条命令失败返回 null。
 */
async function treeBlobs(rootPath: string, specs: readonly string[]): Promise<(string | null)[] | null> {
  const out: (string | null)[] = [];
  try {
    for (let at = 0; at < specs.length; at += BATCH) {
      const batch = specs.slice(at, at + BATCH);
      const { stdout } = await exec("git", ["--no-optional-locks", "-C", rootPath, "cat-file", "--batch-check=%(objectname) %(objecttype)"], {
        input: batch.map((spec) => `${spec}\n`).join(""),
        maxBuffer: 16 * 1024 * 1024,
      });
      const lines = stdout.split("\n");
      batch.forEach((_, index) => {
        const [id, type] = (lines[index] ?? "").split(" ");
        out.push(type === "blob" && id ? id : null);
      });
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * `relPaths`（相对工作区根）里每一条：磁盘上这份是不是 `ref`（分支或提交）里那一版。
 * `prefix` 是工作区根在仓库里的相对位置。`ref` 里没有这个文件算 `mismatch`，读不出来算 `unknown`。
 */
export async function checkBranchVersions(
  rootPath: string,
  prefix: string,
  ref: string,
  relPaths: readonly string[],
): Promise<Map<string, BranchVersionCheck>> {
  const paths = relPaths.filter(lineSafe);
  const [disk, blobs] = await Promise.all([
    diskBlobs(rootPath, paths),
    treeBlobs(rootPath, paths.map((path) => `${ref}:${prefix}${path}`)),
  ]);
  const out = new Map<string, BranchVersionCheck>(relPaths.map((path) => [path, "unknown"]));
  paths.forEach((path, index) => {
    const onDisk = disk.get(path);
    if (onDisk && blobs) out.set(path, blobs[index] === onDisk ? "match" : "mismatch");
  });
  return out;
}

/** 磁盘上这份是哪一次提交落下的；都对不上是 `mismatch`，读不出来是 `unknown`。 */
export type CommitVersionCheck = CommitEvidence | "mismatch" | "unknown";

/**
 * 每条路径：动过它的那几次提交里，落下的 blob 就是磁盘上这份的那一次。
 * 有好几次落下同一份内容时，精确区间里的优先，同档里取最晚的。
 */
export async function checkCommitVersions(
  rootPath: string,
  prefix: string,
  candidates: ReadonlyMap<string, readonly CommitEvidence[]>,
): Promise<Map<string, CommitVersionCheck>> {
  const out = new Map<string, CommitVersionCheck>([...candidates.keys()].map((path) => [path, "unknown"]));
  const paths = [...candidates.keys()].filter(lineSafe);
  if (!paths.length) return out;
  const pairs = paths.flatMap((path) => candidates.get(path)!.map((commit) => ({ path, commit })));
  const [disk, blobs] = await Promise.all([
    diskBlobs(rootPath, paths),
    treeBlobs(rootPath, pairs.map(({ path, commit }) => `${commit.hash}:${prefix}${path}`)),
  ]);
  if (!blobs) return out;
  for (const path of paths) if (disk.has(path)) out.set(path, "mismatch");
  pairs.forEach(({ path, commit }, index) => {
    if (!disk.has(path) || blobs[index] !== disk.get(path)) return;
    const seen = out.get(path)!;
    if (typeof seen === "string" || (commit.exact !== seen.exact ? commit.exact : commit.at > seen.at)) out.set(path, commit);
  });
  return out;
}
