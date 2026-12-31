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
import { buryRow, claimRow, isBuried, mergeRows, settleRow, type RequestTicket, type RowKind } from "./freshness";
import type { MachineState } from "./machineSession";

/** 换连接时清掉的那些；经 Hub 换到另一台电脑时，机器那几样和那台自己的列表由 machineSession 带着新值进来。 */
const CLEARED = {
  online: false, hubOffline: null, projects: [], projectId: null, tasks: [], groups: [],
  machine: null, machines: null, choosing: undefined, machinesProblem: null,
  loaded: false, linkProblem: null, moving: {},
};

/** 列表里还没有它时放哪头。 */
type End = "first" | "last";

function place<T extends { id: string }>(rows: T[], row: T, end: End): T[] {
  if (rows.some((one) => one.id === row.id)) return rows.map((one) => (one.id === row.id ? row : one));
  return end === "first" ? [row, ...rows] : [...rows, row];
}

/** 刚建成的那条。回执慢的时候名单早读到它了，说不定还改过、删过，那就听手上的。 */
function add<T extends { id: string }>(kind: RowKind, rows: T[], row: T, end: End): T[] {
  if (isBuried(kind, row.id) || rows.some((one) => one.id === row.id)) return rows;
  settleRow(kind, row.id);
  return place(rows, row, end);
}

/** 电脑刚答应了的改动：之前发出去的读取看不到它，回来了也不收。 */
function edit<T extends { id: string }>(kind: RowKind, rows: T[], id: string, patch: Partial<T>): T[] {
  settleRow(kind, id);
  return rows.map((row) => (row.id === id ? { ...row, ...patch } : row));
}

function drop<T extends { id: string }>(kind: RowKind, rows: T[], id: string): T[] {
  buryRow(kind, id);
  return rows.filter((row) => row.id !== id);
}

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
  /** 正等着电脑回音的那几件（rows.ts）。 */
  moving: Record<string, true>;
  /** 换过几次连接（换地址、换 key、换电脑都算）。页面拿它认出「我是上一台的」。 */
  generation: number;

  /** 一轮拉取的结果：成了是 null。 */
  setLink: (problem: LinkProblem | null) => void;
  /** 换了连接：上一台的项目、任务、分组和连接状态一并清掉，不留着冒充新连接的数据。 */
  resetConnection: (next?: Partial<MachineState & Pick<State, "projects" | "projectId" | "tasks" | "groups">>) => void;
  setMachineState: (next: Partial<MachineState>) => void;
  setHubOffline: (body: HubOfflineBody | null) => void;
  // 名单和单条都会读、会改，叠在一起时谁更新由 freshness.ts 认：`read` 是发出那次读取时领的票。
  // add* 只收刚建成的；edit* 是电脑刚答应了的那几样，不收回执里的整行：它是哪一刻的说不准。改一条走 rows.ts。
  setProjects: (p: ProjectView[], read: RequestTicket) => void;
  addProject: (p: ProjectView) => void;
  editProject: (id: string, patch: Partial<ProjectView>) => void;
  setProjectId: (id: string | null) => void;
  setTasks: (t: TaskListItem[], read: RequestTicket) => void;
  upsertTask: (t: TaskListItem, read: RequestTicket) => void;
  addTask: (t: TaskListItem) => void;
  /** 已经删成了。 */
  removeTask: (id: string) => void;
  setGroups: (g: Group[], read: RequestTicket) => void;
  addGroup: (g: Group) => void;
  editGroup: (id: string, patch: Partial<Group>) => void;
  /** 已经删成了。 */
  removeGroup: (id: string) => void;
  setMoving: (key: string, on: boolean) => void;
}

export const useStore = create<State>((set) => ({
  ...CLEARED,
  generation: 0,

  setLink: (linkProblem) => set(linkProblem ? { online: false, linkProblem } : { online: true, loaded: true, linkProblem: null }),
  resetConnection: (next) => set((s) => ({ ...CLEARED, ...next, generation: s.generation + 1 })),
  setMachineState: (next) => set(next),
  setHubOffline: (hubOffline) => set({ hubOffline }),
  setProjects: (found, read) => set((s) => ({ projects: mergeRows("projects", found, s.projects, read) })),
  addProject: (p) => set((s) => ({ projects: add("projects", s.projects, p, "last") })),
  editProject: (id, patch) => set((s) => ({ projects: edit("projects", s.projects, id, patch) })),
  setProjectId: (projectId) => set({ projectId }),
  setTasks: (found, read) => set((s) => ({ tasks: mergeRows("tasks", found, s.tasks, read) })),
  upsertTask: (t, read) => set((s) => (claimRow("tasks", t.id, read) ? { tasks: place(s.tasks, t, "first") } : s)),
  addTask: (t) => set((s) => ({ tasks: add("tasks", s.tasks, t, "first") })),
  removeTask: (id) => set((s) => ({ tasks: drop("tasks", s.tasks, id) })),
  setGroups: (found, read) => set((s) => ({ groups: mergeRows("groups", found, s.groups, read) })),
  addGroup: (g) => set((s) => ({ groups: add("groups", s.groups, g, "last") })),
  editGroup: (id, patch) => set((s) => ({ groups: edit("groups", s.groups, id, patch) })),
  removeGroup: (id) => set((s) => ({ groups: drop("groups", s.groups, id) })),
  setMoving: (key, on) => set((s) => {
    const { [key]: _, ...rest } = s.moving;
    return { moving: on ? { ...rest, [key]: true } : rest };
  }),
}));
