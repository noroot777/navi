// Pull projects + tasks into the store — the unit of work the list/status poll
// repeats on a timer (and that pull-to-refresh / settings-save trigger once).
// Keeps the current project selection when still valid (else falls back to the
// first). Records whether the last sync reached the backend, and why not
// (`setLink`); a success also clears the Hub's「你的 Navi 不在线」(these three routes
// are always forwarded to the user's own Navi, so getting them back means it's
// connected again). The offline flag itself is set in api.ts, by a request that
// hits the Hub's 503.
//
// Every write is gated by the ticket taken when this round started (freshness.ts):
// a round from a previous connection, or one overtaken by a later round, writes
// nothing — not the lists, not `online`, not the offline flag.
//
// Via a Hub each round also asks which computers the account has (machineSession.ts):
// that settles which one to pull from, and notices when the current one is unbound.
import { unreachableText } from "./address";
import { api, ApiError } from "./api";
import { getApiKey, getBaseURL, getConnection, switchConnection } from "./config";
import { HubOfflineError, type ConnectionKind } from "./connection";
import { clearDrafts } from "./drafts";
import { currentMachine } from "./currentMachine";
import { claim, issueTicket } from "./freshness";
import type { MachineRef } from "./machines";
import { useStore, type LinkProblem } from "./store";

/**
 * 换一个连接：新的一代当场开始、上一台的缓存当场清掉，之后才等落盘。拉取由调用方接着做。
 * 答的是存没存进手机：没存进这次照样连着用，只是下次打开得重新连，由调用方说。
 */
export async function connectTo(next: { baseURL: string; apiKey: string; kind: ConnectionKind }): Promise<boolean> {
  const saved = switchConnection(next);
  useStore.getState().resetConnection();
  currentMachine.forget();
  try {
    await saved;
    return true;
  } catch (error) {
    console.warn("[navi] 这次的连接没存进手机", error);
    return false;
  }
}

/** 断开：把这台手机从电脑的名册里退掉（电脑连不上就算了，几秒为限），存着的地址和凭证一起删。 */
export async function disconnect(): Promise<void> {
  if (getConnection() === "direct" && getApiKey()) {
    await Promise.race([api.leave().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 3_000))]);
  }
  await connectTo({ baseURL: "", apiKey: "", kind: "direct" });
  clearDrafts();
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
    st.setProjects(projects, ticket);
    const now = useStore.getState().projects;
    const cur = st.projectId;
    st.setProjectId(cur && now.some((p) => p.id === cur) ? cur : (now[0]?.id ?? null));
    st.setTasks(tasks, ticket);
    st.setGroups(groups, ticket);
    st.setLink(null);
    if (claim("hub", ticket)) st.setHubOffline(null);
  } catch (e) {
    if (claim("list", ticket)) useStore.getState().setLink(linkProblemOf(e));
    throw e;
  }
}

function linkProblemOf(error: unknown): LinkProblem {
  if (error instanceof ApiError) {
    return error.status === 401
      ? { text: "这台手机的登录已经失效，重新连接一次", revoked: true }
      : { text: `Navi 暂时答不上来：${error.message}`, revoked: false };
  }
  return { text: error instanceof HubOfflineError ? error.message : unreachableText(getBaseURL() ?? ""), revoked: false };
}
