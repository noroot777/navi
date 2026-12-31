// 名单里的一条怎么改，都从这里走：谁先谁后归 rowWrites.ts 管，没办成就弹一句。
import type { Group, ProjectView } from "@navi/shared";
import { alertFailure } from "./alertFailure";
import { api } from "./api";
import { refreshAll } from "./data";
import { RowWrites } from "./rowWrites";
import { useStore } from "./store";

const aligned = () => void refreshAll().catch(() => {});

const groups = new RowWrites<Group>("groups", {
  find: (id) => useStore.getState().groups.find((row) => row.id === id),
  show: (id, row) => useStore.getState().showGroup(id, row),
  aligned,
});
const projects = new RowWrites<ProjectView>("projects", {
  find: (id) => useStore.getState().projects.find((row) => row.id === id),
  show: (id, row) => useStore.getState().showProject(id, row),
  aligned,
});

export const patchGroup = (id: string, patch: Partial<Pick<Group, "name" | "mode">>): Promise<void> =>
  groups.change(id, (row) => ({ ...row, ...patch }), () => api.patchGroup(id, patch)).then(() => {}, (e) => alertFailure("没改成", e));

export const runGroup = (id: string): Promise<void> =>
  groups.change(id, (row) => ({ ...row, paused: false }), () => api.runGroup(id)).then(() => {}, (e) => alertFailure("没能运行", e));

export const pauseGroup = (id: string): Promise<void> =>
  groups.change(id, (row) => ({ ...row, paused: true }), () => api.pauseGroup(id)).then(() => {}, (e) => alertFailure("没能暂停", e));

export const deleteGroup = (id: string): Promise<void> =>
  groups.change(id, () => null, () => api.deleteGroup(id)).then(() => {}, (e) => alertFailure("没能删除", e));

/** 这个项目的新任务默认用不用单独的工作区。没存上就抛，由那一屏说。 */
export const saveWorktreeDefault = (id: string, useWorktreeDefault: boolean): Promise<unknown> =>
  projects.change(id, (row) => ({ ...row, useWorktreeDefault }), () => api.updateProject(id, { useWorktreeDefault }));
