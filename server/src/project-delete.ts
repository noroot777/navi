// 删一个项目的完整级联（从 project-routes.ts 搬出来，Bot 删除也走这一份，bot/delete.ts）。
// 鉴权由调用方做；这里只管「能不能删」和「删干净」。
import { eq, inArray } from "drizzle-orm";
import { db } from "./db/index.js";
import { acceptCommitOrder, acceptMemory, projects, groups, tasks, notes, noteTasks } from "./db/schema.js";
import { deleteTaskCompletely } from "./task-delete-routes.js";
import { isTaskBusy } from "./task-busy.js";
import { guardDeletionAgainstImport, type DeletionGuard } from "./handoff-transfer-state.js";
import { reconcileGateProcesses } from "./accept-gate-ownership.js";
import { terminalSessions } from "./terminal.js";
import { deleteProjectGitCredential } from "./git-credentials.js";
import { deleteProjectRetro } from "./retro/merge.js";
import { deleteProjectMembers } from "./auth/visibility.js";
import { deleteProjectInvites } from "./auth/project-member-routes.js";

export type ProjectDeleteResult =
  | { ok: true }
  | { ok: false; status: 409 | 502; body: { error: string; taskId?: string } };

const receiving = (): ProjectDeleteResult => ({ ok: false, status: 409, body: { error: "项目正在接收接力，结束后再删除" } });

export async function deleteProjectCascade(pid: string): Promise<ProjectDeleteResult> {
  const guard = guardDeletionAgainstImport({ projectId: pid });
  if (!guard) return receiving();
  try {
    return await deleteProjectRows(pid, guard);
  } finally { guard.release(); }
}

async function deleteProjectRows(pid: string, guard: DeletionGuard): Promise<ProjectDeleteResult> {
  const ptasks = await db.select().from(tasks).where(eq(tasks.projectId, pid));
  if (!guard.include(ptasks)) return receiving();
  // 单任务 DELETE 的生命周期锁在这里同样成立：turn 已占（status 未落 running）、验收
  // （含发布尾段）进行中删掉任务行，结算/尾段会写向不存在的任务（审查实测：项目入口
  // 完全绕过了任务级门禁）。判据与单任务入口共用 isTaskBusy（task-busy.ts）。
  for (const task of ptasks) await reconcileGateProcesses(task.id);
  const live = ptasks.find(isTaskBusy);
  if (live) return { ok: false, status: 409, body: { error: "项目有正在运行/排队/验收中的任务，无法删除", taskId: live.id } };
  // 进入删除态:先挂 tombstone(拒绝该项目新建会话),再清场,再删库。三步共享这一个
  // 标记,并发的终端 POST / 命令 start 就不会在清场之后溜进来变成无主会话(第 2 轮自由
  // 审查实锤)。删成功后把 projectId 转为**永久** deleted 墓碑(endProjectShutdown 的
  // deleted=true):删除开始前已进入创建路由、缓存了 cwd、删除完成后才走到 create 的在途
  // 慢请求,靠执行期布尔 Set 拦不住 —— 永久墓碑让它永远拿不到创建资格(第 3 轮自由审查
  // 实锤)。删失败(deleted 仍为 false)只撤销执行期标记,放行重试。
  terminalSessions.beginProjectShutdown(pid);
  let deleted = false;
  try {
    // 终端会话(内存态)先清场:项目行一删,该项目的 shell/服务就再没有 UI/API 把手,
    // 只能占着全局会话槽继续跑到 server 重启(第 1 轮自由审查实锤)。进程组级终止、
    // 逐个确认;杀不净就拒绝删项目 —— 宁可删除失败,不留无主进程。
    const cleared = await terminalSessions.destroyProject(pid);
    if (!cleared.ok) return { ok: false, status: 502, body: { error: `项目的终端会话 ${cleared.reason}，请先处理再删除` } };
    for (const t of ptasks) {
      // 与单任务 DELETE 同一份级联（审查链/预约/事件/消息/会话/计划/队列位），不留
      // reconcile 收不掉的孤儿（state/event/message/queue item 都没有自愈入口）。
      await deleteTaskCompletely(t.id);
    }
    // 逐个删过了（`deleteTaskCompletely` 连任务行一起删），这一条是兜底：
    // 上面那轮开始之后才建出来的任务行也一并收掉。
    await db.delete(tasks).where(eq(tasks.projectId, pid));
    await db.delete(groups).where(eq(groups.projectId, pid));
    const projectNotes = await db.select({ id: notes.id }).from(notes).where(eq(notes.projectId, pid));
    if (projectNotes.length) await db.delete(noteTasks).where(inArray(noteTasks.noteId, projectNotes.map((note) => note.id)));
    await db.delete(notes).where(eq(notes.projectId, pid));
    await deleteProjectGitCredential(pid);
    await deleteProjectMembers(pid);
    await deleteProjectInvites(pid);
    await db.delete(acceptMemory).where(eq(acceptMemory.projectId, pid));
    await db.delete(acceptCommitOrder).where(eq(acceptCommitOrder.projectId, pid));
    await db.delete(projects).where(eq(projects.id, pid));
    // 先删项目行再清回顾：在途的整理写之前都核对项目还在（retro/apply.ts、consolidate.ts），
    // 删在前，清之后就不会再有迟到的写入；清之前漏进来的那一点也一并清掉。
    await deleteProjectRetro(pid);
    deleted = true;
    return { ok: true };
  } finally {
    terminalSessions.endProjectShutdown(pid, deleted);
  }
}
