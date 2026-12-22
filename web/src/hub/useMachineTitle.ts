import { useEffect, useSyncExternalStore } from "react";
import { setTitlePart } from "../lib/pageTitle.ts";
import { hubMachines, subscribeHubMachines } from "./hubMachines.ts";
import { machineLabel } from "./machineNames.ts";

/** 名下不止一台时，标签页标题写上看的是哪台：两台各开一个标签页，不点进去也分得清。 */
export function useMachineTitle(): void {
  const { machines, current } = useSyncExternalStore(subscribeHubMachines, hubMachines);
  const label = current && machines && machines.length > 1 ? machineLabel(current, machines) : null;
  useEffect(() => {
    if (!label) return;
    setTitlePart("machine", label);
    return () => setTitlePart("machine", null);
  }, [label]);
}
