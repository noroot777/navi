// 名单里已有的一条怎么改，都从这里走：改分组、整组运行和暂停、删分组、项目默认值。
//   · 画的一直是电脑上的样子。等回音的那几件另记在 store 的 `moving` 里，画成「正在……」，电脑确认了才变。
//   · 同一件事一次一个，没回音之前不接第二下。暂停是单独一件，运行没回音也照样当场发出去。
//   · 没等到回音不等于没办成：说一声，照电脑上的重读一遍，状态不对由人再点一次（用户 2026-12-31 定的）。
import type { Group } from "@navi/shared";
import { alertFailure } from "./alertFailure";
import { api, ApiError } from "./api";
import { HubMachineError, HubOfflineError } from "./connection";
import { refreshAll } from "./data";
import { holdConnection, StaleConnectionError } from "./freshness";
import { useStore } from "./store";

export type RowMove = "set" | "run" | "pause" | "delete";
const keyOf = (move: RowMove, id: string) => `${move}:${id}`;

/** 这件事正等着回音吗。 */
export const useMoving = (move: RowMove, id: string): boolean => useStore((s) => !!s.moving[keyOf(move, id)]);

const refreshed = () => refreshAll().catch(() => {});
const answered = (error: unknown) => [ApiError, HubMachineError, HubOfflineError, StaleConnectionError].some((kind) => error instanceof kind);

/** 办成了回 true。`done` 把电脑刚答应的写进名单。 */
async function start(move: RowMove, id: string, title: string, work: () => Promise<unknown>, done?: () => void): Promise<boolean> {
  const { moving, setMoving } = useStore.getState();
  const key = keyOf(move, id);
  if (moving[key]) return false;
  const here = holdConnection();
  setMoving(key, true);
  let ok = false;
  try {
    await work();
    ok = true;
    if (here()) done?.();
  } catch (error) {
    if (answered(error)) alertFailure(title, error);
    else alertFailure("没等到电脑回音", "不知道办成没有。这里会照电脑上的刷新，状态不对就再点一次。");
  }
  if (!here()) return false;
  // 先照电脑上的读一遍再放开，不让人对着旧样子点。
  await refreshed();
  if (here()) setMoving(key, false);
  return ok;
}

export const patchGroup = (id: string, patch: Partial<Pick<Group, "name" | "mode">>): Promise<boolean> =>
  start("set", id, "没改成", () => api.patchGroup(id, patch), () => useStore.getState().editGroup(id, patch));

export const runGroup = (id: string): Promise<boolean> => start("run", id, "没能运行", () => api.runGroup(id));

export const pauseGroup = (id: string): Promise<boolean> => start("pause", id, "没能暂停", () => api.pauseGroup(id));

export const deleteGroup = (id: string): Promise<boolean> =>
  start("delete", id, "没能删除", () => api.deleteGroup(id), () => useStore.getState().removeGroup(id));

/** 这个项目的新任务默认用不用单独的工作区。 */
export const saveWorktreeDefault = (id: string, useWorktreeDefault: boolean): Promise<boolean> =>
  start("set", id, "保存失败", () => api.updateProject(id, { useWorktreeDefault }), () => useStore.getState().editProject(id, { useWorktreeDefault }));
