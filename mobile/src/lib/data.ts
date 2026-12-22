// Pull projects + tasks into the store — the unit of work the list/status poll
// repeats on a timer (and that pull-to-refresh / settings-save trigger once).
// Keeps the current project selection when still valid (else falls back to the
// first). Flips `online` so the drawer dot reflects whether the last sync reached
// the backend; a success also clears the Hub's「你的 Navi 不在线」(these three
// routes are always forwarded to the user's own Navi, so getting them back means
// it's connected again). The offline flag itself is set in api.ts, by a request
// that hits the Hub's 503.
//
// Every write is gated by the ticket taken when this round started (freshness.ts):
// a round from a previous connection, or one overtaken by a later round, writes
// nothing — not the lists, not `online`, not the offline flag.
//
// Via a Hub each round also asks which computers the account has (machineSession.ts):
// that settles which one to pull from, and notices when the current one is unbound.
import { api } from "./api";
import { switchConnection } from "./config";
import type { ConnectionKind } from "./connection";
import { currentMachine } from "./currentMachine";
import { claim, issueTicket } from "./freshness";
import type { MachineRef } from "./machines";
import { useStore } from "./store";

/** 换一个连接：新的一代当场开始、上一台的缓存当场清掉，之后才等落盘。拉取由调用方接着做。 */
export async function connectTo(next: { baseURL: string; apiKey: string; kind: ConnectionKind }): Promise<void> {
  const saved = switchConnection(next);
  useStore.getState().resetConnection();
  currentMachine.forget();
  await saved;
}

/** 经 Hub 换到另一台电脑，接着拉它的列表。拉不到（它不在线）由列表页顶上那一句说。 */
export function switchMachine(machine: MachineRef): void {
  currentMachine.use(machine);
  refreshAll().catch(() => {});
}

export const refreshAll = (): Promise<void> => currentMachine.refresh(api.hubMachines, pullAll);

async function pullAll(): Promise<void> {
  const ticket = issueTicket();
  try {
    const [projects, tasks, groups] = await Promise.all([api.projects(), api.tasks(), api.groups()]);
    if (!claim("list", ticket)) return;
    const st = useStore.getState();
    st.setProjects(projects);
    const cur = st.projectId;
    st.setProjectId(cur && projects.some((p) => p.id === cur) ? cur : (projects[0]?.id ?? null));
    st.setTasks(tasks);
    st.setGroups(groups);
    st.setOnline(true);
    if (claim("hub", ticket)) st.setHubOffline(null);
  } catch (e) {
    if (claim("list", ticket)) useStore.getState().setOnline(false);
    throw e;
  }
}
