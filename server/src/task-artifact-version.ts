import { execFileText as exec } from "./exec.js";
import type { CommitEvidence } from "./task-artifact-scope.js";

// 「它动过这个文件」不等于「磁盘上现在这份是它那一版」：之后可能被人提交改过、合并时解成了别人
// 那一版（合并提交默认不列路径），提交日期也可以回拨。所以拿内容比。
//
// 它那一版的内容编号跟着路径一起从 git 读来（git-diff.ts `readRawChanges`），这里不再回头去问：再问
// 一次就多一种失败，而「没问到」很容易被当成「不一样」。磁盘这一头读不出来，才是 `unknown`。

/** `unknown` = 比不了（转换过滤器起不来、它那一版不是普通文件）。不等于一致，也不等于不一致，要一路带到界面上。 */
export type VersionCheck = "match" | "mismatch" | "unknown";

/** 一次 hash-object 最多核这么多条；批量失败时退回逐条核，挑出读不出来的那几条。 */
const BATCH = 256;

/** 磁盘上这些文件各自的内容编号，读不出来的没有这一项。 */
async function diskBlobs(rootPath: string, paths: readonly string[], flags: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const hash = async (batch: readonly string[], args: readonly string[], input?: string) => {
    const { stdout } = await exec("git", ["--no-optional-locks", "-C", rootPath, "hash-object", ...flags, ...args], {
      input, maxBuffer: 16 * 1024 * 1024,
    });
    const ids = stdout.split("\n");
    batch.forEach((path, index) => {
      const id = ids[index]?.trim();
      if (id) out.set(path, id);
    });
  };
  const alone = async (path: string) => hash([path], ["--", path]).catch(() => {});
  // 带换行的路径塞不进逐行协议，单独核。
  const lines = paths.filter((path) => !/[\r\n]/.test(path));
  for (const path of paths) if (/[\r\n]/.test(path)) await alone(path);
  for (let at = 0; at < lines.length; at += BATCH) {
    const batch = lines.slice(at, at + BATCH);
    try {
      await hash(batch, ["--stdin-paths"], batch.map((path) => `${path}\n`).join(""));
    } catch {
      for (const path of batch) await alone(path);
    }
  }
  return out;
}

/** 每条路径：磁盘上这份对上了 `known` 里的哪一个编号（返回那个编号），或者都不是、比不了。 */
async function matchDisk(
  rootPath: string,
  known: ReadonlyMap<string, readonly (string | null)[]>,
): Promise<Map<string, { blob: string } | "mismatch" | "unknown">> {
  const paths = [...known.keys()];
  // 先按 `.gitattributes` 转换过再比，对不上的再拿原始字节比一次：过滤器坏了、换行规则是提交之后
  // 才加的，转换后的编号都会变，而文件一个字节没动。
  const converted = await diskBlobs(rootPath, paths, []);
  const hits = (ids: ReadonlyMap<string, string>, path: string) => known.get(path)!.includes(ids.get(path) ?? "");
  const raw = await diskBlobs(rootPath, paths.filter((path) => !hits(converted, path)), ["--no-filters"]);
  return new Map(paths.map((path): [string, { blob: string } | "mismatch" | "unknown"] => {
    const ids = [converted, raw].find((candidate) => hits(candidate, path));
    if (ids) return [path, { blob: ids.get(path)! }];
    return [path, converted.has(path) && !known.get(path)!.includes(null) ? "mismatch" : "unknown"];
  }));
}

/** 磁盘上这份是不是任务分支（或验收快照）落成的那一版。`blobs` 的键相对工作区根。 */
export async function checkBranchVersions(
  rootPath: string,
  blobs: ReadonlyMap<string, string | null>,
): Promise<Map<string, VersionCheck>> {
  const matched = await matchDisk(rootPath, new Map([...blobs].map(([path, blob]) => [path, [blob]])));
  return new Map([...matched].map(([path, hit]) => [path, typeof hit === "string" ? hit : "match"]));
}

/** 磁盘上这份是哪一次提交落下的；都对不上是 `mismatch`，比不了是 `unknown`。 */
export type CommitVersionCheck = CommitEvidence | "mismatch" | "unknown";

/**
 * 每条路径：动过它的那几次提交里，落下的内容就是磁盘上这份的那一次。
 * 有好几次落下同一份内容时，精确区间里的优先，同档里取最晚的。
 */
export async function checkCommitVersions(
  rootPath: string,
  candidates: ReadonlyMap<string, readonly CommitEvidence[]>,
): Promise<Map<string, CommitVersionCheck>> {
  const matched = await matchDisk(rootPath, new Map([...candidates].map(([path, commits]) => [path, commits.map(({ blob }) => blob)])));
  return new Map([...matched].map(([path, hit]): [string, CommitVersionCheck] => {
    if (typeof hit === "string") return [path, hit];
    const landed = candidates.get(path)!.filter(({ blob }) => blob === hit.blob);
    return [path, landed.reduce((best, commit) => (
      (commit.exact !== best.exact ? commit.exact : commit.at > best.at) ? commit : best))];
  }));
}
