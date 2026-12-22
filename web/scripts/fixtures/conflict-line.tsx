import { StrictMode, useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import type { TaskPrerequisites } from "@navi/shared/prerequisites";
import type { TaskMergeConflict } from "@navi/shared/merge-conflict";
import { conflictActionsOf } from "../../src/task-detail/conflictActions.ts";
import { ConflictLine } from "../../src/task-detail/ConflictLine.tsx";
import { PrerequisiteWait } from "../../src/task-detail/PrerequisiteWait.tsx";
import "../../src/styles/global.css";

// 会话最后那一行的两种冲突：和目标分支的（ConflictLine）、几条前置合不到一起的（PrerequisiteWait）。
// 挂的是生产组件和生产的动作（conflictActions.ts）；任务快照由测试推进来。
type Stage = { conflict?: TaskMergeConflict | null; prerequisites?: TaskPrerequisites | null; readOnly?: boolean };

function Fixture() {
  const [stage, setStage] = useState<Stage>({});
  const [notice, setNotice] = useState("");
  const [opened, setOpened] = useState("");
  const notify = useCallback((message: string) => setNotice(message), []);
  Object.assign(window, { pushStage: setStage });
  const actions = stage.readOnly ? undefined : conflictActionsOf("t-1", notify);
  return (
    <main style={{ padding: 24 }}>
      {stage.conflict && <ConflictLine conflict={stage.conflict} onResolve={actions?.resolve} />}
      {stage.prerequisites && <PrerequisiteWait view={stage.prerequisites} onOpenTask={setOpened} onRetryConflict={actions?.retry} />}
      <p data-testid="notice">{notice}</p>
      <p data-testid="opened">{opened}</p>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Fixture /></StrictMode>);
