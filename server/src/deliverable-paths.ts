import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "./db/index.js";
import { tasks } from "./db/schema.js";
import type { WorkspaceRoot } from "./file-browser.js";
import { pathLens } from "./path-lens.js";
import { RUNS_DIR, UPLOADS_DIR } from "./paths.js";
import { expandHome, isInsidePath } from "./platform.js";
import { isolatedWorkspaceOwner } from "./task-workspace.js";

// 成品的路径怎么认：工作目录里的记相对路径（文件查看器用的同一个主键，验收后工作区清掉了还能拿它
// 去仓库里找），外面的记绝对路径。交清单的那一头和面板读的这一头用同一套，同一个文件才只出现一次。

export type Place = {
  /** 工作目录里的是相对路径（posix 分隔符），外面的是绝对路径。 */
  path: string;
  abs: string;
  outside: boolean;
  /** 写的是「这个任务自己的工作目录里的它」，不是仓库里某个绝对路径。 */
  own: boolean;
};

/** navi 自己建的任务工作区：`<仓库>/.worktrees/<任务>/<相对路径>`。 */
const WORKTREE = /[/\\]\.worktrees[/\\]([^/\\]+)[/\\](.+)$/;

/** 审查那一轮留下的证据。按形状认：数据目录搬过家，老任务的回复里写的还是搬家前的位置。 */
const REVIEW_EVIDENCE = /[/\\]runs[/\\][^/\\]+[/\\]review[/\\]/;

/**
 * 返回一个认路径的函数。认不了的给 null：`~别人/…`、附件和审查证据、别的任务的工作区。
 * `crew` = 跟这个任务同一摊活的其他任务（团队的执行者）。
 */
export async function deliverablePlacer(
  task: typeof tasks.$inferSelect,
  root: WorkspaceRoot,
  crew: readonly string[] = [],
): Promise<(raw: string) => Promise<Place | null>> {
  const lens = pathLens();
  const [base, ...internal] = await Promise.all([root.path, UPLOADS_DIR, RUNS_DIR].map(lens.canonical));
  const mine = new Set([task.id, ...crew, await isolatedWorkspaceOwner(task)]);
  // 工作目录自己就在一个任务工作区里（跟着别的任务的目录干活）：那个目录也是它的。
  const host = WORKTREE.exec(join(base!, "x"))?.[1];
  if (host) mine.add(host);
  return async (raw) => {
    const written = expandHome(raw.trim());
    if (!written || written.startsWith("~")) return null;
    const relativeTo = !isAbsolute(written);
    const abs = await lens.canonical(resolve(base!, written));
    if (REVIEW_EVIDENCE.test(abs) || internal.some((dir) => isInsidePath(dir, abs, sep))) return null;
    const worktree = WORKTREE.exec(abs);
    if (worktree && !mine.has(worktree[1]!)) return null;
    if (abs !== base && isInsidePath(base!, abs, sep) && !(worktree && !host)) {
      return { path: relative(base!, abs).split(sep).join("/"), abs, outside: false, own: relativeTo || !!worktree };
    }
    // 自己的工作区已经清掉、看的是仓库：同一条相对路径就是合并后的那一份。
    if (worktree) return { path: worktree[2]!.split(sep).join("/"), abs: join(base!, worktree[2]!), outside: false, own: true };
    return { path: abs, abs, outside: true, own: false };
  };
}

export async function crewOf(task: typeof tasks.$inferSelect): Promise<(typeof tasks.$inferSelect)[]> {
  return task.mode === "team" ? db.select().from(tasks).where(eq(tasks.parentId, task.id)) : [];
}
