import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { eq } from "drizzle-orm";
import type { ArtifactKind } from "./artifact-kind.js";
import { db } from "./db/index.js";
import { tasks } from "./db/schema.js";
import { crewOf, deliverablePlacer, type Place } from "./deliverable-paths.js";
import { execFileText as exec } from "./exec.js";
import type { WorkspaceRoot } from "./file-browser.js";
import { fileDigest } from "./file-digest.js";
import { resolveOpenableLocalPath } from "./local-open-routes.js";
import { deliverableKind, replyFiles, savedCopy, type ReplyFile } from "./reply-files.js";
import { parseDeliverables, type Deliverable } from "./task-deliverables.js";
import { isolatedWorkspaceOwner } from "./task-workspace.js";
import { uploadNameOf } from "./uploads.js";

// 「这个任务交出来的成品」。来源只有两个，都是任务自己说的：交付时列的清单（task-deliverables.ts），
// 和给用户的回复里给出的文件、图片（reply-files.ts）。**不从磁盘上的痕迹去推是谁做的**：命令写出来的
// 文件没有可靠的归属证据，而忘了说的那一个不出现，是用户接受的代价（2026-12-29）。
//
// 只用行内代码提到的路径，是没交清单的任务才拿来补的：交了清单，正文里再提到的多半是在讲源码。

export interface TaskArtifact {
  /** 工作目录里的是相对路径——跟文件树、文件查看器用的是同一个主键；外面的是绝对路径。 */
  path: string;
  name: string;
  dir: string;
  kind: ArtifactKind;
  size: number | null;
  mtime: string | null;
  /** 交付时写的那一句说明。 */
  note?: string;
  /** 交出来之后又改过 / 现在找不到了。 */
  state?: "changed" | "missing";
  /** 在工作目录外面，中间栏摊不开；`openable` = 本机程序能打开，否则只能去文件夹里看。 */
  outside?: { openable: boolean };
  /** 原图没了、或者在中间栏摊不开的地方，这是正文贴它那一刻存下的副本（附件名）。 */
  copy?: string;
}

type Candidate = Place & { kind: ArtifactKind; listed?: Deliverable; said?: ReplyFile & { taskId: string } };

/** 说完那句话之后，收尾、落盘还会晚一点点。 */
const SETTLE_MS = 5000;

const git = (root: string, args: string[]) => exec("git", ["--no-optional-locks", "-C", root, ...args], { maxBuffer: 32 * 1024 * 1024 })
  .then(({ stdout }) => new Set(stdout.split("\0").filter(Boolean)));

/**
 * 工作区清掉以后，合并进来的那一版里有没有它、合并之后又变过没有。
 *
 * 那一版里没有的，再看仓库现在的提交里有没有：验收分几次才做完的（头一次没东西可合、补了提交再点一次），
 * 台账上记的还是头一次那个提交。这种说不出后来变没变，就不说。
 */
async function mergedCopies(root: string, task: typeof tasks.$inferSelect, paths: string[]) {
  const version = task.acceptedMergeCommit ?? task.acceptedPendingTree ?? "HEAD";
  const spec = ["--", ...paths.map((path) => `:(literal)${path}`)];
  const none = () => new Set<string>();
  if (!paths.length) return { present: none(), changed: none() };
  const filesIn = (tree: string) => git(root, ["ls-tree", "--name-only", "-z", tree, "--", ...paths]).catch(none);
  const [merged, current, differs] = await Promise.all([
    filesIn(version),
    filesIn("HEAD"),
    git(root, ["diff", "--name-only", "--relative", "-z", version, ...spec]).catch(none),
  ]);
  return { present: new Set([...merged, ...current]), changed: new Set([...merged].filter((path) => differs.has(path))) };
}

async function changedSince({ abs, listed, said }: Candidate, info: { size: number; mtime: Date }): Promise<boolean> {
  if (!listed) return !!said?.at && info.mtime.getTime() > Date.parse(said.at) + SETTLE_MS;
  if (info.size !== listed.size) return true;
  if (info.mtime.toISOString() === listed.mtime) return false;
  return !listed.digest || await fileDigest(abs) !== listed.digest;
}

/** 按交出来的先后，新的在前。 */
export async function readTaskArtifacts(taskId: string, root: WorkspaceRoot): Promise<TaskArtifact[]> {
  const task = (await db.select().from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!task) return [];
  const crew = await crewOf(task);
  const place = await deliverablePlacer(task, root, crew.map((row) => row.id));
  const found = new Map<string, Candidate>();
  for (const owner of [task, ...crew]) {
    const listed = parseDeliverables(owner.deliverables);
    for (const item of listed) {
      const where = await place(item.path);
      if (where) found.set(where.path, { ...where, kind: deliverableKind(item.path) ?? "file", listed: item });
    }
    for (const said of await replyFiles(owner.id)) {
      const where = await place(said.path);
      if (!where) continue;
      const known = found.get(where.path);
      if (said.mentioned && listed.length && !known) continue;
      // 给过链接的，后面再顺口提到也还是给过的。
      const mentioned = said.mentioned && (known?.said?.mentioned ?? true);
      found.set(where.path, { ...where, kind: said.kind, ...known, said: { ...said, mentioned, taskId: owner.id } });
    }
  }

  // 有自己工作区的任务，工作区已经不在了：相对路径指的是合并后的那一份，仓库里碰巧同名的不算。
  const cleaned = root.source === "repo" && root.gitRepo && !!await isolatedWorkspaceOwner(task);
  const merged = cleaned
    ? await mergedCopies(root.path, task, [...found.values()].filter((item) => item.own).map((item) => item.path))
    : null;
  const artifacts = await Promise.all([...found.values()].map(async (item): Promise<TaskArtifact | null> => {
    const { path, abs, kind, listed, said, outside, own } = item;
    const inMerge = merged && own ? merged : null;
    const info = inMerge && !inMerge.present.has(path) ? null : await stat(abs).catch(() => null);
    const base: Pick<TaskArtifact, "path" | "name" | "dir" | "kind" | "note" | "copy"> = { path, name: basename(path), dir: path.split(/[/\\]/).slice(0, -1).join("/"), kind, ...(listed?.note ? { note: listed.note } : {}) };
    const here = info?.isFile() ? info : null;
    if (!here && !listed && said?.mentioned) return null; // 只是提到、又找不到的，多半本来就不是文件
    const saved = kind === "image" && said && (!here || outside) ? await savedCopy(said.taskId, said.sessionId, said.path) : null;
    const copy = saved && uploadNameOf(saved);
    if (copy) base.copy = copy;
    if (!here) return { ...base, size: null, mtime: null, state: "missing" };
    const changed = inMerge ? inMerge.changed.has(path) : await changedSince(item, here);
    return {
      ...base,
      size: here.size,
      mtime: here.mtime.toISOString(),
      ...(changed ? { state: "changed" as const } : {}),
      ...(outside ? { outside: { openable: !!await resolveOpenableLocalPath(abs) } } : {}),
    };
  }));
  const at = (path: string) => found.get(path)!.said?.at ?? found.get(path)!.listed?.at ?? "9";
  return artifacts.filter((item) => item !== null).sort((a, b) => at(b.path).localeCompare(at(a.path)));
}
