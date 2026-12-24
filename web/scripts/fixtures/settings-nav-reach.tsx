// 设置页铺满一屏（同工作区里的接法：外壳 100% 高，文档本身不滚），导航条目取最多的那一档：多人模式的实例管理员，
// 又装在桌面壳里（多出「桌面应用」「关于与更新」）。断言在 test-settings-nav-reach.mjs 和 test-about-settings.mjs
// （后者经 window.__shell 换壳报的状态、看页面点了什么）。
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { AuthState, ProjectView } from "@navi/shared";
import "../../src/styles/global.css";
import "../../src/styles/workspace.css";
import { AuthContext } from "../../src/auth/authContext.ts";
import { SettingsPage } from "../../src/settings/SettingsPage.tsx";
import type { SettingsSection } from "../../src/settings/sections.ts";

// 桌面壳的入口（mac 那种），状态立刻回。
const shell = {
  actions: [] as string[],
  state: {
    platform: "mac", version: "0.0.0", local: true, updates: false,
    login: { checked: false, enabled: true }, remote: { checked: false, enabled: true, pending: false }, mcp: true,
  } as Record<string, unknown>,
  push(patch: Record<string, unknown> = {}) {
    Object.assign(shell.state, patch);
    (window as unknown as { __naviAppState?: (s: unknown) => void }).__naviAppState?.({ ...shell.state });
  },
};
Object.assign(window, {
  __shell: shell,
  webkit: { messageHandlers: { naviApp: { postMessage: ({ action }: { action: string }) => {
    if (action !== "state") shell.actions.push(action);
    setTimeout(() => shell.push(), 0);
  } } } },
});

const realFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (new URL(href, location.origin).pathname.startsWith("/api/")) {
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(input as never, init);
};

const project = { id: "p-one", name: "第一个项目", repoPath: "/workspace/p-one", myRole: "admin" } as unknown as ProjectView;
const authState = {
  mode: "multi", needsSetup: false, needsAccessKey: false, needsOnboarding: false, rootDir: "/srv", homeDir: "/srv/admin",
  user: { id: "u1", name: "管理员", role: "admin", dirName: "admin", status: "active" },
} as unknown as AuthState;

function Fixture() {
  const [section, setSection] = useState<SettingsSection>("shortcuts");
  return (
    <AuthContext.Provider value={{ state: authState, refresh: async () => {} }}>
      <SettingsPage
        section={section}
        anchor={null}
        onAnchorSettled={() => {}}
        project={project}
        tasks={[]}
        groups={[]}
        onSection={(next) => setSection(next)}
        onBack={() => {}}
        onProjectUpdated={() => {}}
        onProjectDeleted={() => {}}
        onTaskUpdated={() => {}}
        onGroupsChanged={() => {}}
        notify={() => {}}
      />
    </AuthContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
