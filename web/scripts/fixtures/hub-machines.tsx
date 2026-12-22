// 经 Hub 打开、名下有几台电脑时的界面（断言在 test-hub-machines-dom.mjs）。真组件、真 store，接口由测试打桩：
// 状态栏（左边那颗切换）、页顶那一句、离开前的确认框、一格真草稿，加上「绑定本机」卡。
//   ?machine=<编号>  这个文档是哪一台的；  ?card  把状态栏换成绑定卡（设置页里那张）。
import "../../src/lib/storageRenameBoot.ts";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import type { AuthState } from "@navi/shared";
import "../../src/styles/global.css";
import { AuthContext } from "../../src/auth/authContext.ts";
import { HubBindCard } from "../../src/hub/HubBindCard.tsx";
import { HubNotice } from "../../src/hub/HubNotice.tsx";
import { refreshHubPresence, setHubView } from "../../src/hub/hubPresence.ts";
import { MachineLeaveDialog } from "../../src/hub/MachineLeaveDialog.tsx";
import { DraftProvider, useDraft } from "../../src/lib/DraftStore.tsx";
import { useLeaveHold } from "../../src/lib/leaveGuard.ts";
import { request } from "../../src/lib/apiClient.ts";
import { StatusBar } from "../../src/workspace/StatusBar.tsx";
import type { TerminalDock } from "../../src/workspace/useTerminalDock.ts";

declare global {
  interface Window {
    /** 立刻去 Hub 问一次，不等轮询。 */
    __ask: () => void;
    __notes: string[];
  }
}
window.__ask = refreshHubPresence;
window.__notes = [];
const note = (message: string) => { window.__notes.push(message); };

const card = new URLSearchParams(location.search).has("card");

function Draft() {
  const draft = useDraft("composer:p1");
  const [holding, setHolding] = useState(false);
  useLeaveHold(holding, "正在上传的附件");
  return (
    <main style={{ height: 500, padding: 80 }}>
      <textarea aria-label="任务说明" value={draft.text} onChange={(event) => draft.setText(event.target.value)} />
      <label><input type="checkbox" checked={holding} onChange={(event) => setHolding(event.target.checked)} />有附件在传</label>
    </main>
  );
}

void request<AuthState>("/auth/state").then((state) => {
  setHubView(state);
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <AuthContext.Provider value={{ state, refresh: async () => true }}>
        <DraftProvider>
          {card && <HubBindCard notify={note} />}
          <Draft />
          {!card && <StatusBar currentProject={null} taskMode={false} canUseTerminal={false} connected terminal={{} as TerminalDock} />}
        </DraftProvider>
        <div className="top-notices"><HubNotice /></div>
        <MachineLeaveDialog />
      </AuthContext.Provider>
    </StrictMode>,
  );
});
