import type { ProjectView } from "@navi/shared";

// 单栏布局里「新建…」不挑项目就打开，落在上次用的那个项目（docs/bots.md §7）。「用过」= 在新建框里选过它、
// 在它那一行点过「在此项目新建」、或者在它里面建成过一条任务。只记在本机：它是这台机器上手顺的事。
const STORAGE_KEY = "navi:last-create-project";

export function writeLastCreateProject(projectId: string): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, projectId);
  } catch {
    // 存不下就只是下次默认落回当前项目。
  }
}

/** 上次用的那个项目；没记过、或者那个项目已经看不见了，返回 null。 */
export function lastCreateProject(projects: ProjectView[]): ProjectView | null {
  try {
    const id = window.localStorage.getItem(STORAGE_KEY);
    return id ? projects.find((project) => project.id === id) ?? null : null;
  } catch {
    return null;
  }
}
