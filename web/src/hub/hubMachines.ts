// 名下有哪几台电脑、各自在不在线（docs/hub.md 6.7）。左下角的切换、页顶那一句、「绑定本机」卡读的都是这一份。
//
// 权威在 Hub 的 `/api/hub/machines`（它自己答，本机不在线也问得到）。什么时候去问：
//  · hubPresence 那一份每变一次：页面看的这台掉线、连回、被解绑，不在线的那段它每 10 秒问一次；
//  · 页面回到前台、打开切换菜单（`reload`）；「绑定本机」卡挂着时它自己定时问。
// 页面看的这台在不在线只认 hubPresence：它随事件流走，比列表新，两处不会各说各的。
// 读不到（Hub 还没有这个接口、网断了）时 `machines` 留着上一份，从没读到过就是 null：各处当作没有别的电脑，不报错。
import type { HubMachineView, HubPresence } from "@navi/shared/hub";
import { coalescedReader } from "../lib/coalescedReader.ts";
import { hubMachine } from "../lib/hubMachine.ts";
import { hubAccountApi } from "./hubApi.ts";
import { hubPresence, subscribeHubPresence } from "./hubPresence.ts";
import type { NamedMachine } from "./machineNames.ts";

/** 比「绑定本机」卡 15 秒的刷新长：慢到错过一次刷新的答复照样采用（coalescedReader）。 */
const READ_TIMEOUT_MS = 45_000;

export interface HubMachines {
  /** 按绑定先后排；还没读到过是 null。 */
  machines: HubMachineView[] | null;
  /** 最近一次读失败的原因；读到了就清掉。 */
  error: string | null;
  /** 页面看的这台，记的是最后一次知道的名字：被解绑之后 Hub 不再报它，还得说得出是哪台。不是经 Hub 看某一台 = null。 */
  current: NamedMachine | null;
}

const EMPTY: HubMachines = { machines: null, error: null, current: null };
let view: HubMachines = EMPTY;
let presence: HubPresence | null = null;
const listeners = new Set<() => void>();

function set(next: HubMachines): void {
  view = next;
  for (const listener of listeners) listener();
}

function build(machines: HubMachineView[] | null, error: string | null): HubMachines {
  const online = presence?.machine?.id === hubMachine ? !!presence?.online : null;
  const rows = machines?.map((row) => (row.id === hubMachine && online !== null && row.online !== online ? { ...row, online } : row)) ?? null;
  const known = hubMachine ? rows?.find((row) => row.id === hubMachine) ?? (presence?.machine?.id === hubMachine ? presence.machine : null) : null;
  return { machines: rows, error, current: known ? { id: known.id, name: known.name } : view.current };
}

const reader = coalescedReader(
  () => hubAccountApi.machines().catch((error: unknown) => {
    if (presence) set({ ...view, error: error instanceof Error ? error.message : "读不出绑定" });
    throw error;
  }),
  (machines) => { if (presence) set(build(machines, null)); },
  { timeoutMs: READ_TIMEOUT_MS },
);

export function reloadHubMachines(): void {
  if (presence) reader.reload();
}

/** 刚解绑了一台：当场从列表里去掉，解绑之前发出的读作废。 */
export function forgetHubMachine(fingerprint: string): void {
  reader.invalidate();
  if (view.machines) set({ ...view, machines: view.machines.filter((row) => row.fingerprint !== fingerprint) });
  reloadHubMachines();
}

/** 刚改了一台的名字：当场换上，改名之前发出的读作废。 */
export function adoptHubMachine(row: HubMachineView): void {
  reader.invalidate();
  if (view.machines) set(build(view.machines.map((one) => (one.fingerprint === row.fingerprint ? row : one)), view.error));
  reloadHubMachines();
}

subscribeHubPresence(() => {
  const had = presence;
  presence = hubPresence();
  if (!presence) {
    if (had) {
      reader.invalidate();
      set(EMPTY);
    }
    return;
  }
  set(build(view.machines, view.error));
  reader.reload();
});

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") reloadHubMachines();
  });
}

export const hubMachines = (): HubMachines => view;

export function subscribeHubMachines(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
