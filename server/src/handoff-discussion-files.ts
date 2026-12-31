// 同一场的背景和前段发言一起交接。只认这两种产物，不递归接收、删除对端指定的任意目录。
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { RUNS_DIR } from "./paths.js";
import { discussionInventory } from "./handoff-discussions.js";
import { isDiscussionArtifact } from "./handoff-discussion-protocol.js";
import { HandoffError, type HandoffManifest } from "./handoff-types.js";
import { payloadBytes, type UploadRewrites } from "./handoff-uploads.js";

const validId = /^[A-Za-z0-9_-]{1,64}$/;
const spoken = /^spoken-before-[A-Za-z0-9_-]+\.md$/;

function directory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new HandoffError(`讨论目录异常，无法安全迁移：${path}`, 409);
  return !!stat;
}

export function discussionFilesOnDisk(taskId: string, inventory: Map<string, Set<string>>) {
  const root = join(RUNS_DIR, taskId);
  const files: { abs: string; rel: string }[] = [];
  for (const id of inventory.keys()) if (!validId.test(id)) throw new HandoffError("讨论编号非法");
  if (!directory(root) || !directory(join(root, "discussions"))) return files;
  for (const [id, backgrounds] of inventory) {
    for (const folder of ["", "background"]) {
      const rel = `discussions/${id}${folder ? "/" + folder : ""}`;
      const dir = join(root, rel);
      if (!directory(dir)) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (folder ? !backgrounds.has(entry.name) : !spoken.test(entry.name)) continue;
        if (!entry.isFile()) throw new HandoffError(`讨论文件异常：${rel}/${entry.name}`, 409);
        files.push({ abs: join(dir, entry.name), rel: rel + "/" + entry.name });
      }
    }
  }
  return files;
}

function incomingFiles(m: HandoffManifest) {
  const items = m.freeWorkflow!.discussions!;
  const byId = new Map(items.map(item => [item.id, item]));
  const paths = new Set<string>();
  const files = m.files.filter(isDiscussionArtifact).flatMap(file => {
    const rel = file.rel.replaceAll("\\", "/");
    const [root, id, name, child, ...rest] = rel.split("/");
    const owner = byId.get(id);
    const known = child === undefined ? spoken.test(name) : name === "background" && owner?.background.some(f => f.path === child);
    if (root !== "discussions" || !owner || rest.length || paths.has(rel) || !known) {
      // v1 会把目录里遗留的其它场次也带过来，不能让它们重新落地。
      if (m.version === 1) return [];
      throw new HandoffError(`讨论文件路径重复、非法或不属于清单：${file.rel}`);
    }
    paths.add(rel);
    return { ...file, rel };
  });
  for (const item of items) {
    for (const entry of item.background) {
      if (!entry.path || paths.has(`discussions/${item.id}/background/${entry.path}`)) continue;
      if (m.version === 2) throw new HandoffError("讨论快照缺少背景文件");
      entry.path = null;
    }
  }
  return files;
}

function removeEmpty(path: string) {
  try { rmdirSync(path); } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      console.warn("[handoff] 讨论空目录清理失败", error);
    }
  }
}

// 暂存区在任务目录外、同一文件系统上。替换只移动目录项，不对原来的 0444 文件开写，也不改变它的模式。
export async function withDiscussionSnapshot(
  m: HandoffManifest, rewrites: UploadRewrites, notes: string[], persist: () => Promise<void>,
) {
  const items = m.freeWorkflow?.discussions;
  if (items === undefined) return persist();
  const taskId = m.task.id;
  const files = incomingFiles(m);
  const inventory = await discussionInventory(taskId);
  for (const item of items) {
    const names = inventory.get(item.id) ?? new Set<string>();
    for (const file of item.background) if (file.path) names.add(file.path);
    inventory.set(item.id, names);
  }
  if (!inventory.size) return persist();
  const root = join(RUNS_DIR, taskId);
  await mkdir(RUNS_DIR, { recursive: true });
  const tmp = await mkdtemp(join(RUNS_DIR, ".handoff-discussions-"));
  const undo: (() => void)[] = [];
  let keepBackup = false;
  try {
    for (const [i, file] of files.entries()) {
      const data = payloadBytes(file, rewrites);
      if (!data) throw new HandoffError(`讨论文件超限：${file.rel}`, 413);
      const staged = join(tmp, "new-" + i);
      await writeFile(staged, data);
      await chmod(staged, 0o444);
    }
    const old = discussionFilesOnDisk(taskId, inventory);
    const move = (from: string, to: string) => {
      renameSync(from, to);
      undo.push(() => renameSync(to, from));
    };
    for (const [i, file] of old.entries()) move(file.abs, join(tmp, "old-" + i));
    for (const [i, file] of files.entries()) {
      const dest = join(root, file.rel);
      const dir = dirname(dest);
      const first = mkdirSync(dir, { recursive: true });
      if (first) undo.push(() => {
        for (let path = dir; path.length >= first.length; path = dirname(path)) removeEmpty(path);
      });
      if (lstatSync(dest, { throwIfNoEntry: false })) throw new HandoffError(`讨论文件冲突：${file.rel}`, 409);
      move(join(tmp, "new-" + i), dest);
    }
    await persist();
    undo.length = 0;
    for (const id of inventory.keys()) {
      const dir = join(root, "discussions", id);
      removeEmpty(join(dir, "background"));
      removeEmpty(dir);
    }
  } catch (error) {
    if (error instanceof HandoffError && error.unsettled) {
      // 补偿事务也失败时库中可能仍是新任务，保留两份文件供核对。
      keepBackup = true;
      error.message += `，讨论快照备份保留在 ${tmp}`;
      throw error;
    }
    for (const restore of undo.reverse()) {
      try { restore(); } catch (failure) {
        keepBackup = true;
        console.error("[handoff] 讨论存档恢复失败", failure);
      }
    }
    if (keepBackup) {
      const failed = new HandoffError(`讨论存档恢复不完整，请检查备份目录 ${tmp}`, 500);
      failed.unsettled = true;
      throw failed;
    }
    throw error;
  } finally {
    if (!keepBackup) await rm(tmp, { force: true, recursive: true, maxRetries: 3 }).catch(error => {
      notes.push("讨论临时目录清理失败，请检查接收机日志");
      console.warn("[handoff] 讨论临时目录清理失败", tmp, error);
    });
  }
}
