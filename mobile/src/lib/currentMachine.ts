// machineSession.ts 接上这个 app 的 store 和存储。
import { getBaseURL, getConnection, rememberedMachine, rememberMachine } from "./config";
import { draftScope, moveDrafts } from "./drafts";
import { createMachineSession } from "./machineSession";
import { useStore } from "./store";

export const currentMachine = createMachineSession({
  viaHub: () => getConnection() === "hub",
  get: () => useStore.getState(),
  set: (next) => useStore.getState().setMachineState(next),
  lists: () => {
    const { projects, projectId, tasks, groups } = useStore.getState();
    return { projects, projectId, tasks, groups };
  },
  reset: (next, lists) => useStore.getState().resetConnection({ ...next, ...lists }),
  remembered: rememberedMachine,
  remember: rememberMachine,
  identified: (machine) => moveDrafts(draftScope(getBaseURL(), null), draftScope(getBaseURL(), machine.id)),
});
