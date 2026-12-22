// machineSession.ts 接上这个 app 的 store 和存储。
import { getConnection, rememberedMachine, rememberMachine } from "./config";
import { createMachineSession } from "./machineSession";
import { useStore } from "./store";

export const currentMachine = createMachineSession({
  viaHub: () => getConnection() === "hub",
  get: () => useStore.getState(),
  set: (next) => useStore.getState().setMachineState(next),
  reset: (next) => useStore.getState().resetConnection(next),
  remembered: rememberedMachine,
  remember: rememberMachine,
});
