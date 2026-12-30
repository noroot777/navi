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
  loaded: false, linkProblem: null,
};

/** `revoked` = 凭证不作数了，等不来，得重新连。 */
export interface LinkProblem {
  text: string;
  revoked: boolean;
}

interface State extends MachineState {
  online: boolean;
  /** 经 Hub 时 Hub 最近一次回的「你的 Navi 不在线」；连回来（下一轮拉取成功）就清掉。 */
  hubOffline: HubOfflineBody | null;
  /** 这个连接上拉成过一轮没有。没拉成之前，空列表不等于「还没有项目」。 */
  loaded: boolean;
  /** 最近一轮为什么没拉成，给人看的一句；拉成就清掉。是「本机不在线」时界面先看 hubOffline，那边说得更细。 */
  linkProblem: LinkProblem | null;
  projects: ProjectView[];
  projectId: string | null;
  tasks: TaskListItem[];
  groups: Group[];
  /** 换过几次连接（换地址、换 key、换电脑都算）。页面拿它认出「我是上一台的」。 */
  generation: number;

  /** 一轮拉取的结果：成了是 null。 */
  setLink: (problem: LinkProblem | null) => void;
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

  setLink: (linkProblem) => set(linkProblem ? { online: false, linkProblem } : { online: true, loaded: true, linkProblem: null }),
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
