import { useEffect, useRef, useState } from "react";
import type { TerminalSessionInfo } from "../lib/api.ts";
import { isActionFresh, type ActionToken } from "../lib/latestInteraction.ts";
import type { useTerminalDock } from "./useTerminalDock.ts";

// 常用命令弹层（CommandsLauncher）的后续动作落到哪个项目。窄栏布局里弹层永远是当前项目的；单栏布局里
// 每个项目那一行都有 ▶，弹层可以是别的项目的。两条规矩：
//  · 弹层里的动作说的是**弹层那个项目**：「管理」去它的设置，「看日志」开它的会话 —— 先把上下文项目换过去
//    （终端账本只收当前项目的会话，这是对的，见 useTerminalDock 的 openSession）。
//  · 只有**用户此刻的这一下**能换当前项目：点「执行」之后人已经去做别的了，回执迟到时照旧交给终端账本，
//    由它拒掉并提示一句，不把人拽回那个项目。判据是动作号（latestInteraction）。
export function useCommandsWiring({ canUseTerminal, openSignal, projectId, terminal, enterProject, onManage }: {
  canUseTerminal: boolean;
  openSignal: number;
  projectId: string | null;
  terminal: Pick<ReturnType<typeof useTerminalDock>, "openSession">;
  enterProject: (projectId: string) => void;
  onManage: () => void;
}) {
  const current = useRef(projectId);
  current.current = projectId;
  // 换过去之后要等终端账本认了新项目（下一次渲染）才开得进去。
  const [pendingLog, setPendingLog] = useState<TerminalSessionInfo | null>(null);
  const { openSession } = terminal;
  useEffect(() => {
    if (!pendingLog || pendingLog.projectId !== projectId) return;
    setPendingLog(null);
    openSession(pendingLog);
  }, [openSession, pendingLog, projectId]);
  return {
    canUseTerminal,
    openSignal,
    // 启动/看日志:会话对象直接交给账本挂成 tab 并展开抽屉(不必再回服务端问一次它是谁)。
    onOpenCommandLog: (session: TerminalSessionInfo, intent: ActionToken) => {
      if (session.projectId !== current.current && isActionFresh(intent)) {
        enterProject(session.projectId);
        setPendingLog(session);
        return;
      }
      openSession(session);
    },
    onManageCommands: (target: string) => {
      if (target !== current.current) enterProject(target);
      onManage();
    },
  };
}
