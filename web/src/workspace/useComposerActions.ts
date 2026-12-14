import { useCallback, type Dispatch, type SetStateAction } from "react";
import type { Group, GroupMode, HandoffTarget, ProjectView, Task, TaskListItem } from "@navi/shared";
import { api } from "../lib/api.ts";
import type { useTasks } from "../lib/useTasks.ts";
import { mergeCreatedTask, mergeTaskSnapshot } from "./createdTaskMerge.ts";
import { writeLastCreateProject } from "./lastCreateProject.ts";
import type { TaskScopeKind } from "./taskScope.ts";
import { pushTaskHistoryEntry } from "./workspaceHistory.ts";
import type { ComposerState } from "./workspaceUrl.ts";

type Tasks = ReturnType<typeof useTasks>;

// 新建面板交回来的那几件事：建好了（插进列表、选中、随手记回链）、入队波及的成员快照、带进来的种子用完摘掉、
// 面板里新建分组。从 WorkspaceShell 拆出来，只是因为它们是一组、而壳已经很长了。
export function useComposerActions({ setTasks, confirmedDeleteIds, setComposer, setTaskId, setRemoteSelection, scopeKind, currentProject, writeGroups, notify }: {
  setTasks: Tasks["setTasks"];
  confirmedDeleteIds: Tasks["confirmedDeleteIds"];
  setComposer: Dispatch<SetStateAction<ComposerState | null>>;
  setTaskId: (taskId: string | null) => void;
  setRemoteSelection: (selection: { task: TaskListItem; target: HandoffTarget } | null) => void;
  scopeKind: TaskScopeKind;
  currentProject: ProjectView | null;
  /** 写分组快照（useProjectGroups）：不是当前项目的写入会被扔掉。 */
  writeGroups: (projectId: string, update: (rows: Group[]) => Group[]) => void;
  notify: (message: string) => void;
}) {
  // 入队响应带回的全体成员快照走同一条合并路径:每份都按 updatedAt 与本地行裁决,
  // 在途的更晚 SSE 更新不会被旧响应盖掉;**缺行不插入**(本页已删除的成员不被旧快照
  // 复活,见 createdTaskMerge.ts;新任务的首次插入由 createTask 负责)。两个排队入口
  // (新建面板、任务详情检查器)共用,不依赖「成功后再 GET」确认入队。
  const applyTaskSnapshots = useCallback((snapshots: Task[]) => {
    setTasks((current) => snapshots.reduce(mergeTaskSnapshot, current));
  }, [setTasks]);
  const createTask = (task: Task, noteIds: string[] = [], ownsComposer = true) => {
    // 迟到的创建完成回写:任务已被确认删除(本页删的,或另一页面删、本页经权威列表
    // 刷新确认的)时跳过回插——不回插、不自动选中、不做随手记回链。「创建并排队」等
    // 慢网络在途提交完成时,刚建的任务可能已经被删掉;mergeCreatedTask 的缺行占位是
    // 给「事件没送到的真正首次插入」用的,分不出这种缺行,只能靠失效记录裁决
    // (第 7、8 轮审查;记录的构成见 useTasks.confirmedDeleteIds 注释)。
    // 收面板只在 ownsComposer(发起提交的面板还挂着)时做:面板还开着等提交,不收会
    // 困在 busy 态;但用户已切走又新开的面板不归这次提交管,收掉等于把人正在写的
    // 新任务关了(第 9 轮审查)。
    if (confirmedDeleteIds.current.has(task.id)) {
      if (ownsComposer) setComposer(null);
      return;
    }
    // 合并策略(为什么已存在就不覆盖)见 createdTaskMerge.ts 顶部注释。
    setTasks((current) => mergeCreatedTask(current, task));
    // 单栏布局的「新建…」默认落在上次用的项目，建成一条就算用过。
    writeLastCreateProject(task.projectId);
    pushTaskHistoryEntry(task, window, scopeKind);
    setTaskId(task.id);
    setRemoteSelection(null);
    if (ownsComposer) setComposer(null);
    for (const noteId of noteIds) api.patchNote(noteId, { taskId: task.id }).catch(() => notify("任务已创建，但随手记回链写入失败"));
  };
  // 带进来的那份内容（随手记转任务）并进草稿之后就摘掉：它是一次性投递，留在状态里
  // 的话面板下次重挂会把同一段再拼一遍。
  const dropComposerSeed = useCallback(
    () => setComposer((current) => current?.draft ? { ...current, draft: null } : current),
    [setComposer],
  );
  const createComposerGroup = async (name: string, mode: GroupMode): Promise<Group> => {
    if (!currentProject) throw new Error("先选择一个项目");
    const projectId = currentProject.id;
    const created = await api.createGroup({ projectId, name, mode });
    try {
      const rows = await api.groups(projectId);
      writeGroups(projectId, () => rows);
    } catch {
      writeGroups(projectId, (current) => current.some((group) => group.id === created.id) ? current : [...current, created]);
      notify("分组已创建，但分组列表刷新失败");
    }
    return created;
  };

  return { applyTaskSnapshots, createTask, dropComposerSeed, createComposerGroup };
}
