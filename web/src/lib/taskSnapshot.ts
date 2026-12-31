type TaskSnapshot = {
  updatedAt: string;
  backgroundRevision?: number;
  acceptGateRunning?: boolean;
  monitorRunning?: boolean;
  upstreamStalled?: boolean;
  disputeOpen?: boolean;
  prerequisites?: import("@navi/shared/prerequisites").TaskPrerequisites;
  mergeConflict?: import("@navi/shared/merge-conflict").TaskMergeConflict;
  aside?: import("@navi/shared").TaskAside;
  dispatchSuggestions?: import("@navi/shared/dispatch-suggestion").DispatchSuggestion[];
  dispatchWithdrawals?: import("@navi/shared/dispatch-suggestion").WithdrawnSuggestion[];
};

export function mergeTaskSnapshotFields<T extends TaskSnapshot>(current: T, incoming: T, keepEqual = false): T {
  const base = current.updatedAt > incoming.updatedAt || (keepEqual && current.updatedAt === incoming.updatedAt)
    ? current : incoming;
  // 版本号一样时再比任务行：服务端先读行、再读版本号，读到一半行变了，就会有一份按旧行算、却带着新版本号的快照。
  const ahead = (current.backgroundRevision ?? -1) - (incoming.backgroundRevision ?? -1);
  const background = ahead > 0 || (ahead === 0 && current.updatedAt > incoming.updatedAt) ? current : incoming;
  if (background.backgroundRevision === undefined) return base;
  return { ...base, backgroundRevision: background.backgroundRevision,
    acceptGateRunning: background.acceptGateRunning, monitorRunning: background.monitorRunning,
    upstreamStalled: background.upstreamStalled, disputeOpen: background.disputeOpen,
    prerequisites: background.prerequisites, mergeConflict: background.mergeConflict, aside: background.aside,
    dispatchSuggestions: background.dispatchSuggestions, dispatchWithdrawals: background.dispatchWithdrawals };
}
