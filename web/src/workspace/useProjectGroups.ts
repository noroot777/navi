import { useCallback, useEffect, useRef, useState } from "react";
import type { Group } from "@navi/shared";
import { api } from "../lib/api.ts";

const NO_GROUPS: Group[] = [];

// 当前项目的分组列表。快照带着它是哪个项目的：读的时候不是当前项目的就当没有，写的时候（读回来、新建完
// 回填）不是当前项目的就扔掉 —— 换了项目之后上一个项目迟到的那份不许盖掉这个项目的分组（新建框里选了
// 别家的分组，提交时会被服务端拒掉）。所有写入都走 write，别在外面另存一份。
export function useProjectGroups(projectId: string | null, notify: (message: string) => void) {
  const [snapshot, setSnapshot] = useState<{ projectId: string | null; rows: Group[] }>({ projectId: null, rows: NO_GROUPS });
  const current = useRef(projectId);
  current.current = projectId;
  const write = useCallback((forProject: string, update: (rows: Group[]) => Group[]) => {
    if (current.current !== forProject) return;
    setSnapshot((previous) => ({ projectId: forProject, rows: update(previous.projectId === forProject ? previous.rows : NO_GROUPS) }));
  }, []);
  const refresh = useCallback(() => {
    if (!projectId) return;
    api.groups(projectId)
      .then((rows) => write(projectId, () => rows))
      .catch((error) => { if (current.current === projectId) notify(error instanceof Error ? error.message : "分组列表读取失败"); });
  }, [notify, projectId, write]);
  useEffect(() => { refresh(); }, [refresh]);
  const groups = snapshot.projectId === projectId && projectId ? snapshot.rows : NO_GROUPS;
  return { groups, refresh, write };
}
