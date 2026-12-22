// 几版代码**合在一起**合不合得来：按先后一个一个累计合，不碰任何工作区和分支（`git merge-tree` + `commit-tree`）。
//
// 两两都合得来不等于合在一起合得来（一方改了目录名、另两方在新旧位置各加一个同名文件）。下游开工定起点
// （prerequisite-start-point.ts）和「这份冲突解掉没有」（conflict-settle.ts、conflict-delivery.ts）问的是同一件事，
// 都走这里：各判各的，就会一边说解掉了、一边开不了工。
import { execFileText as exec } from "./exec.js";
import { NAVI_GIT_IDENTITY_ENV } from "./navi-commit-identity.js";
import { containsCommit } from "./task-branch-plan.js";

export type MergedTree = { kind: "tree"; tree: string } | { kind: "conflict"; files: string[] } | { kind: "error"; why: string };

/** 两版能不能干净地合在一起。退出码 1 才是冲突；别的非零是 git 自己没算成，不许当冲突（那会平白叫醒一条前置）。 */
export async function mergeTree(repo: string, ours: string, theirs: string): Promise<MergedTree> {
  const args = ["-C", repo, "merge-tree", "--write-tree", "--no-messages", "--name-only", "-z", ours, theirs];
  try {
    const tree = (await exec("git", args)).stdout.split("\0")[0]!.trim();
    return tree ? { kind: "tree", tree } : { kind: "error", why: "git 没给出结果" };
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: string; stderr?: string; message?: string };
    const [tree, ...files] = (failure.stdout ?? "").split("\0").filter(Boolean);
    if (failure.code === 1 && tree) return { kind: "conflict", files };
    return { kind: "error", why: (failure.stderr || failure.message || String(error)).trim().split("\n")[0]! };
  }
}

/** 被别的候选包含的不再单独合：它已经在那一版里了。同一个提交不许出现两次（会互相当成被包含）。 */
export async function uncovered<T extends { commit: string }>(repo: string, picks: T[]): Promise<T[]> {
  const kept: T[] = [];
  for (const entry of picks) {
    let covered = false;
    for (const other of picks) {
      if (other !== entry && await containsCommit(repo, entry.commit, other.commit)) { covered = true; break; }
    }
    if (!covered) kept.push(entry);
  }
  return kept;
}

/** 把合好的树落成一个提交，当下一次累计合并的一方。 */
export async function commitMerge(repo: string, tree: string, parents: [string, string], message: string): Promise<string> {
  return (await exec("git", ["-C", repo, "commit-tree", tree, "-p", parents[0], "-p", parents[1], "-m", message],
    { env: { ...process.env, ...NAVI_GIT_IDENTITY_ENV } })).stdout.trim();
}

export type Together = { kind: "clean" } | { kind: "conflict"; files: string[] } | { kind: "error"; why: string };

/** 这几个提交照这个先后合在一起，合不合得来。 */
export async function mergeTogether(repo: string, commits: string[]): Promise<Together> {
  try {
    const kept = await uncovered(repo, [...new Set(commits)].map((commit) => ({ commit })));
    let acc = kept[0]?.commit;
    for (const { commit } of kept.slice(1)) {
      const merged = await mergeTree(repo, acc!, commit);
      if (merged.kind !== "tree") return merged;
      acc = await commitMerge(repo, merged.tree, [acc!, commit], "navi: 预演合并");
    }
    return { kind: "clean" };
  } catch (error) {
    return { kind: "error", why: error instanceof Error ? error.message : String(error) };
  }
}
