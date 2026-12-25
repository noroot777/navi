// Hub 自己那一页（`/hub`），断言在 test-hub-program-dom.mjs。真组件，接口由测试打桩。
import "../../src/lib/storageRenameBoot.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { AuthState } from "@navi/shared";
import "../../src/styles/global.css";
import { AuthContext } from "../../src/auth/authContext.ts";
import { HubHome } from "../../src/hub/HubHome.tsx";
import { setHubView } from "../../src/hub/hubPresence.ts";
import { request } from "../../src/lib/apiClient.ts";

void request<AuthState>("/auth/state").then((state) => {
  setHubView(state);
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <AuthContext.Provider value={{ state, refresh: async () => true }}><HubHome /></AuthContext.Provider>
    </StrictMode>,
  );
});
