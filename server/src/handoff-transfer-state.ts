import { readStorageEnv } from "@navi/shared/env-names";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { TaskHandoff } from "@navi/shared";
import { and, eq } from "drizzle-orm";
import { db } from "./db/index.js";
import { projects, tasks } from "./db/schema.js";
import { sameFingerprint } from "./handoff-identity.js";
import { HandoffError } from "./handoff-types.js";
import { DATA_DIR } from "./paths.js";

type ImportScope = {
  taskId: string;
  targetProjectId: string;
  archive?: { projectId: string; parentId: string | null };
};
type Deletion = { taskIds: Set<string>; projectId?: string };
const importsInFlight = new Map<string, ImportScope>();
const deletions = new Set<Deletion>();
const cancellationsInFlight = new Set<string>();
const SAFE_TASK_ID = /^[A-Za-z0-9_-]{6,64}$/;
const SAFE_TRANSFER_ID = /^[A-Za-z0-9_-]{1,64}$/;

const stateRoot = (() => {
  const dbPath = readStorageEnv(process.env, "NAVI_DB");
  return dbPath && dbPath !== ":memory:"
    ? join(dirname(resolve(dbPath)), "handoff-canceled")
    : join(DATA_DIR, "handoff-canceled");
})();

function cancellationPath(taskId: string, transferId: string, sourceFingerprint: string): string {
  const key = createHash("sha256")
    .update(sourceFingerprint).update("\0").update(taskId).update("\0").update(transferId)
    .digest("hex");
  return join(stateRoot, `${key}.json`);
}

// 删除先占位再读行、等仓库锁。导入先保护目标，读到旧档再把原项目和父任务一起纳入。
// 两边都不排队，以免等到旧档已被移回覆盖，才执行针对旧档发起的删除。
function overlaps(scope: ImportScope, deletion: Deletion): boolean {
  return deletion.taskIds.has(scope.taskId)
    || (!!scope.archive?.parentId && deletion.taskIds.has(scope.archive.parentId))
    || (deletion.projectId !== undefined &&
      (deletion.projectId === scope.targetProjectId || deletion.projectId === scope.archive?.projectId));
}

export function guardDeletionAgainstImport(root: { taskId: string } | { projectId: string }) {
  const deletion: Deletion = "taskId" in root
    ? { taskIds: new Set([root.taskId]) } : { taskIds: new Set(), projectId: root.projectId };
  const conflicts = () => {
    for (const scope of importsInFlight.values()) if (overlaps(scope, deletion)) return true;
    return false;
  };
  if (conflicts()) return null;
  deletions.add(deletion);
  return {
    // 级联清单查出后整批占住，避免删到一半才遇到后面某条任务正在导入。
    include(rows: { id: string }[]) {
      for (const row of rows) deletion.taskIds.add(row.id);
      return !conflicts();
    },
    release() { deletions.delete(deletion); },
  };
}

export type DeletionGuard = NonNullable<ReturnType<typeof guardDeletionAgainstImport>>;

function checkDeletion(scope: ImportScope) {
  for (const deletion of deletions) {
    if (overlaps(scope, deletion)) throw new HandoffError("任务或项目正在删除，暂不能接力或移回", 409);
  }
}

export function isHandoffImporting(taskId: string): boolean {
  return importsInFlight.has(taskId);
}

export function beginHandoffImport(taskId: string, targetProjectId: string): boolean {
  if (importsInFlight.has(taskId) || cancellationsInFlight.has(taskId)) return false;
  const scope = { taskId, targetProjectId };
  checkDeletion(scope);
  importsInFlight.set(taskId, scope);
  return true;
}

export function protectHandoffArchive({ id, projectId, parentId }: typeof tasks.$inferSelect): void {
  const scope = importsInFlight.get(id)!;
  scope.archive = { projectId, parentId };
  checkDeletion(scope);
}

export function endHandoffImport(taskId: string): void {
  importsInFlight.delete(taskId);
}

export class ImportConflict extends HandoffError {
  constructor(reason: string) { super(`${reason}，已回滚，请重新预检`, 409); }
}

// 两条接收路径都在写完任务、提交历史和快照之前核对实际归属。项目路径决定文件落点。
export async function assertImportTarget(
  tx: Pick<typeof db, "select">, project: typeof projects.$inferSelect, taskId: string, handoff: string,
) {
  const [landed] = await tx.select({ id: tasks.id }).from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(eq(tasks.id, taskId), eq(tasks.handoff, handoff), eq(projects.id, project.id),
      eq(projects.createdAt, project.createdAt), eq(projects.repoPath, project.repoPath)));
  if (!landed) throw new ImportConflict("接力任务或目标项目已变更");
}

export function assertHandoffNotCanceled(taskId: string, transferId?: string | null, sourceFingerprint?: string | null): void {
  if (!transferId || !sourceFingerprint) return;
  if (existsSync(cancellationPath(taskId, transferId, sourceFingerprint))) {
    throw new HandoffError("这次接力已由来源机安全撤销，旧请求不能再导入；需要迁移时请重新发起一次接力", 409);
  }
}

function markerOf(raw: string | null): TaskHandoff | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as TaskHandoff; } catch { return null; }
}

export async function cancelPendingInboundTransfer(input: {
  taskId: string;
  transferId: string;
  sourceFingerprint: string;
  returning: boolean;
  returnTransferId?: string | null;
}): Promise<void> {
  const { taskId, transferId, sourceFingerprint, returning, returnTransferId } = input;
  if (!SAFE_TASK_ID.test(taskId)) throw new HandoffError("taskId 非法", 400);
  if (!SAFE_TRANSFER_ID.test(transferId)
    || (returnTransferId != null && !SAFE_TRANSFER_ID.test(returnTransferId))) {
    throw new HandoffError("transferId 非法", 400);
  }
  if (importsInFlight.has(taskId) || cancellationsInFlight.has(taskId)) {
    throw new HandoffError("对端正处理这次导入或撤销，暂时不能恢复本机任务；稍后再试", 409);
  }
  cancellationsInFlight.add(taskId);
  try {
    const row = (await db.select({ handoff: tasks.handoff }).from(tasks).where(eq(tasks.id, taskId))).at(0);
    if (returning && !row) throw new HandoffError("原机没有这条任务的历史存档", 404);
    if (row) {
      const marker = markerOf(row.handoff);
      const unchangedReturnArchive = returning
        && marker?.direction === "out" && !marker.pending
        && Boolean(marker.peerFp) && sameFingerprint(marker.peerFp!, sourceFingerprint)
        && (!marker.transferId || marker.transferId === returnTransferId);
      if (!unchangedReturnArchive) {
        throw new HandoffError("对端已经收到这份任务，不能恢复本机旧副本；请原样重试接力以幂等收口", 409);
      }
    }
    mkdirSync(stateRoot, { recursive: true });
    const path = cancellationPath(taskId, transferId, sourceFingerprint);
    if (!existsSync(path)) {
      writeFileSync(path, JSON.stringify({ taskId, transferId, sourceFingerprint, at: new Date().toISOString() }));
    }
  } finally {
    cancellationsInFlight.delete(taskId);
  }
}
