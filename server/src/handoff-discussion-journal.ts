// 先写路径映射，再切换目录项。提交位随讨论行一起改变，重启不靠任务标记或文件内容猜事务结果。
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmdirSync } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "./db/index.js";
import { handoffDiscussionInstalls as installs } from "./db/schema.js";
import { RUNS_DIR } from "./paths.js";
import { HandoffError, type HandoffFilePayload } from "./handoff-types.js";
import { payloadBytes, type UploadRewrites } from "./handoff-uploads.js";

type Install = typeof installs.$inferSelect;
type Plan = Install["plan"];
const tempDir = (entry: Install) => join(RUNS_DIR, ".handoff-discussions-" + entry.token);
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function syncDirectory(path: string) {
  try {
    const fd = openSync(path, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch (error) {
    // 有些文件系统不提供目录句柄或目录 fsync。
    if (!["EISDIR", "ENOTSUP", "EINVAL", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

function removeEmpty(path: string) {
  try { rmdirSync(path); } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

function folders(ids: string[]) {
  return ["", "discussions", ...ids.flatMap(id => [`discussions/${id}`, `discussions/${id}/background`])];
}

function checkDirs(entry: Install) {
  const { taskId, token, plan } = entry;
  if (entry.runsRoot !== RUNS_DIR || !/^[a-f0-9-]{36}$/.test(token) || !/^[A-Za-z0-9_-]{6,64}$/.test(taskId)
    || !plan.ids.every(id => /^[A-Za-z0-9_-]{1,64}$/.test(id))
    || ![...plan.previous, ...plan.incoming].every(rel =>
      /^discussions\/[A-Za-z0-9_-]+\/(?:background\/|spoken-before-)[A-Za-z0-9_-]+\.md$/.test(rel)
      && plan.ids.includes(rel.split("/")[1]))) {
    throw new Error(`讨论快照日志与本机目录不符：${taskId}`);
  }
  const dirs = folders(plan.ids);
  if (plan.createdDirs.some(path => !dirs.includes(path))) throw new Error("讨论快照目录记录无效");
  const paths = [...dirs.map(rel => join(RUNS_DIR, taskId, rel)), tempDir(entry)];
  for (const path of paths) {
    const info = stat(path);
    if (info && !info.isDirectory()) throw new Error(`讨论快照目录异常：${path}`);
  }
  return paths;
}

function flushMoves(dirs: string[]) {
  for (const dir of [...dirs].reverse()) if (stat(dir)) syncDirectory(dir);
  syncDirectory(RUNS_DIR);
}

// 首次落库的广播失败若触发补偿删行，提交位也随补偿事务退回。
export async function markDiscussionCommit(tx: Pick<typeof db, "update">, taskId: string, committed: boolean) {
  await tx.update(installs).set({ phase: committed ? "committed" : "switching" }).where(eq(installs.taskId, taskId));
}

async function settle(entry: Install) {
  const { plan, taskId, phase } = entry;
  const root = join(RUNS_DIR, taskId);
  const tmp = tempDir(entry);
  const dirs = checkDirs(entry);
  if (phase === "switching") {
    if (!stat(tmp)) throw new Error(`讨论快照备份缺失：${tmp}`);
    // new-i 还在即尚未安装或已经撤下；old-i 还在即尚未恢复。重放中再次退出也能继续。
    for (const [i, rel] of plan.incoming.entries()) {
      const staged = join(tmp, "new-" + i);
      if (!stat(staged)) renameSync(join(root, rel), staged);
    }
    flushMoves(dirs);
    for (const [i, rel] of plan.previous.entries()) {
      const backup = join(tmp, "old-" + i);
      if (stat(backup)) renameSync(backup, join(root, rel));
    }
    for (const rel of [...plan.createdDirs].reverse()) removeEmpty(join(root, rel));
    flushMoves(dirs);
    // 清理临时文件中途退出，重启时不能把已清掉的 new-i 再当成已安装。
    await db.update(installs).set({ phase: "staging" }).where(eq(installs.taskId, taskId));
  } else if (phase === "committed") {
    for (const id of plan.ids) {
      const dir = join(root, "discussions", id);
      removeEmpty(join(dir, "background"));
      removeEmpty(dir);
    }
  } else if (phase !== "staging") {
    throw new Error(`讨论快照日志阶段异常：${taskId}`);
  }
  await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
  syncDirectory(RUNS_DIR);
  await db.delete(installs).where(eq(installs.taskId, taskId));
}

export async function recoverDiscussionSnapshots(taskId?: string) {
  const entries = await db.select().from(installs).where(taskId ? eq(installs.taskId, taskId) : undefined);
  for (const entry of entries) await settle(entry);
}

export async function installDiscussionFiles(
  taskId: string, ids: string[], previous: string[], files: HandoffFilePayload[], rewrites: UploadRewrites,
  persist: () => Promise<void>, notes: string[],
) {
  const root = join(RUNS_DIR, taskId);
  const plan: Plan = {
    ids, previous, incoming: files.map(f => f.rel),
    createdDirs: folders(ids).filter(rel => !stat(join(root, rel))),
  };
  const row: Install = { taskId, token: randomUUID(), runsRoot: RUNS_DIR, phase: "staging", plan };
  const tmp = tempDir(row);
  await db.insert(installs).values(row);
  try {
    await mkdir(tmp, { mode: 0o700 });
    for (const [i, file] of files.entries()) {
      const data = payloadBytes(file, rewrites);
      if (!data) throw new HandoffError(`讨论文件超限：${file.rel}`, 413);
      const staged = await open(join(tmp, "new-" + i), "wx");
      try {
        await staged.writeFile(data);
        await staged.chmod(0o444);
        await staged.sync();
      } finally { await staged.close(); }
    }
    syncDirectory(tmp);
    syncDirectory(RUNS_DIR);
    const dirs = checkDirs(row);
    await db.update(installs).set({ phase: "switching" }).where(eq(installs.taskId, taskId));
    for (const [i, rel] of previous.entries()) renameSync(join(root, rel), join(tmp, "old-" + i));
    flushMoves(dirs);
    for (const [i, rel] of plan.incoming.entries()) {
      const dest = join(root, rel);
      mkdirSync(dirname(dest), { recursive: true });
      if (stat(dest)) throw new HandoffError(`讨论文件冲突：${rel}`, 409);
      renameSync(join(tmp, "new-" + i), dest);
    }
    flushMoves(dirs);
    await persist();
  } catch (error) {
    try { await recoverDiscussionSnapshots(taskId); } catch (failure) {
      const failed = new HandoffError(`讨论存档恢复未完成，已保留日志和备份 ${tmp}：${String(failure)}`, 500);
      failed.unsettled = true;
      throw failed;
    }
    throw error;
  }
  // 数据库已提交，清场失败只留待下次恢复，不向源机报成未接收。
  await settle({ ...row, phase: "committed" }).catch(error => {
    notes.push("讨论临时目录清理未完成，接收机将在重启或重试时继续清理");
    console.warn("[handoff] 讨论临时目录清理失败", tmp, error);
  });
}
