// Pull projects + tasks into the store — the unit of work the list/status poll
// repeats on a timer (and that pull-to-refresh / settings-save trigger once).
// Keeps the current project selection when still valid (else falls back to the
// first). Flips `online` so the drawer dot reflects whether the last sync reached
// the backend; a success also clears the Hub's「你的 Navi 不在线」(these three
// routes are always forwarded to the user's own Navi, so getting them back means
// it's connected again). The offline flag itself is set in api.ts, by whichever
// request hits the Hub's 503 first.
import { api } from "./api";
import { useStore } from "./store";

export async function refreshAll(): Promise<void> {
  try {
    const [projects, tasks, groups] = await Promise.all([api.projects(), api.tasks(), api.groups()]);
    const st = useStore.getState();
    st.setProjects(projects);
    const cur = st.projectId;
    st.setProjectId(cur && projects.some((p) => p.id === cur) ? cur : (projects[0]?.id ?? null));
    st.setTasks(tasks);
    st.setGroups(groups);
    st.setOnline(true);
    st.setHubOffline(null);
  } catch (e) {
    useStore.getState().setOnline(false);
    throw e;
  }
}
