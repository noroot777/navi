// Global app state (zustand): the projects/tasks that the polling layer keeps
// fresh. The mobile client pulls over plain REST on a timer — no SSE — so this
// store is just the shared cache those polls write into, plus an `online` flag
// (did the last sync reach the backend?) for the drawer's connection dot, and
// `hubOffline` (reached the Hub, but the user's own Navi isn't connected to it).
// Conversation content is NOT here: the task screen owns it locally, polled from
// the session .md (see app/task/[id].tsx).
import { create } from "zustand";
import type { ProjectView, TaskListItem, Group } from "@navi/shared";
import type { HubOfflineBody } from "@navi/shared/hub";
import type { MachineState } from "./machineSession";

/** 换连接时清掉的那些；经 Hub 换到另一台电脑时，机器那几样和那台自己的列表由 machineSession 带着新值进来。 */
const CLEARED = {
  online: false, hubOffline: null, projects: [], projectId: null, tasks: [], groups: [],
  machine: null, machines: null, choosing: undefined, machinesProblem: null,
};

interface State extends MachineState {
  online: boolean;
  /** 经 Hub 时 Hub 最近一次回的「你的 Navi 不在线」；连回来（下一轮拉取成功）就清掉。 */
  hubOffline: HubOfflineBody | null;
  projects: ProjectView[];
  projectId: string | null;
  tasks: TaskListItem[];
  groups: Group[];
  /** 换过几次连接（换地址、换 key、换电脑都算）。页面拿它认出「我是上一台的」。 */
  generation: number;

  setOnline: (b: boolean) => void;
  /** 换了连接：上一台的项目、任务、分组和连接状态一并清掉，不留着冒充新连接的数据。 */
  resetConnection: (next?: Partial<MachineState & Pick<State, "projects" | "projectId" | "tasks" | "groups">>) => void;
  setMachineState: (next: Partial<MachineState>) => void;
  setHubOffline: (body: HubOfflineBody | null) => void;
  setProjects: (p: ProjectView[]) => void;
  upsertProject: (p: ProjectView) => void;
  setProjectId: (id: string | null) => void;
  setTasks: (t: TaskListItem[]) => void;
  upsertTask: (t: TaskListItem) => void;
  removeTask: (id: string) => void;
  setGroups: (g: Group[]) => void;
  upsertGroup: (g: Group) => void;
  removeGroup: (id: string) => void;
}

export const useStore = create<State>((set) => ({
  ...CLEARED,
  generation: 0,

  setOnline: (online) => set({ online }),
  resetConnection: (next) => set((s) => ({ ...CLEARED, ...next, generation: s.generation + 1 })),
  setMachineState: (next) => set(next),
  setHubOffline: (hubOffline) => set({ hubOffline }),
  setProjects: (projects) => set({ projects }),
  upsertProject: (p) =>
    set((s) => ({
      projects: s.projects.some((x) => x.id === p.id) ? s.projects.map((x) => (x.id === p.id ? p : x)) : [...s.projects, p],
    })),
  setProjectId: (projectId) => set({ projectId }),
  setTasks: (tasks) => set({ tasks }),
  upsertTask: (t) =>
    set((s) => ({
      tasks: s.tasks.some((x) => x.id === t.id) ? s.tasks.map((x) => (x.id === t.id ? t : x)) : [t, ...s.tasks],
    })),
  removeTask: (id) => set((s) => ({ tasks: s.tasks.filter((t) => t.id !== id) })),
  setGroups: (groups) => set({ groups }),
  upsertGroup: (g) =>
    set((s) => ({
      groups: s.groups.some((x) => x.id === g.id) ? s.groups.map((x) => (x.id === g.id ? g : x)) : [...s.groups, g],
    })),
  removeGroup: (id) => set((s) => ({ groups: s.groups.filter((g) => g.id !== id) })),
}));
