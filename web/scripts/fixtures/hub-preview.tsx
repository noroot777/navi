// 经 Hub 打开时的预览入口（断言在 test-hub-preview-dom.mjs）。真组件：回复框那排键、预览指正那一格；
// 换掉的只有 fetch、事件通道和 window.open。文档上带着机器编号（hub-preview.html 的 meta），和 Hub 发的页面一样。
import { useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import type { AuthState, Task } from "@navi/shared";
import type { FreeWorkflowPreviewState } from "@navi/shared/free-workflow";
import type { HubPresence } from "@navi/shared/hub";
import "../../src/styles/global.css";
import "../../src/styles/task-reply.css";
import "../../src/styles/free-workflow.css";
import { AuthContext } from "../../src/auth/authContext.ts";
import { FreeWorkflowToolbar } from "../../src/free-workflow/useFreeWorkflowActions.tsx";
import { setHubView } from "../../src/hub/hubPresence.ts";
import { DraftProvider } from "../../src/lib/DraftStore.tsx";
import { PREVIEW_TAB, PreviewPane, usePreviewTab } from "../../src/preview-workspace/previewTab.tsx";

const TASK = "T-1";
const GATEWAY = `/api/tasks/${TASK}/preview/open/main`;
const DIRECT = "http://localhost:51048/";

type Mode = "off" | "direct" | "proxied";
const query = new URLSearchParams(location.search);
let mode = (query.get("mode") ?? "off") as Mode;
let ownNavi = query.get("own") === "1";

const calls = { starts: 0, stops: 0, opens: [] as string[], unmarked: [] as string[] };
window.open = ((url?: string | URL) => { calls.opens.push(String(url ?? "")); return null; }) as typeof window.open;

const preview = (): FreeWorkflowPreviewState => {
  const url = mode === "off" ? null : mode === "direct" ? DIRECT : GATEWAY;
  return {
    gen: url ? "g1" : null, running: !!url, starting: false, hasLog: !!url, url, port: url ? 51048 : null, command: "npm run dev",
    startedAt: url ? "2026-12-22T00:00:00.000Z" : null, proxied: mode === "proxied", ownNavi: !!url && ownNavi,
    services: url ? [{ id: "main", name: "前端", command: "npm run dev", status: "ready", url, port: 51048, lentPort: 51048 }] : [],
  };
};

const reply = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

class FakeEventSource {
  addEventListener() {}
  close() {}
}
(window as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const authState = (configured: boolean | undefined): AuthState => ({
  mode: "multi", workplace: "local", needsSetup: false, needsAccessKey: false, user: { id: "u1", username: "li", role: "member" },
  rootDir: null, homeDir: null, needsOnboarding: false, localOnly: false, desktopApp: false,
  hub: {
    bound: true, pick: "ok", machine: { id: "aaaa1111", name: "公司的 Mac" }, online: true, version: "0.4.0", webHash: null, lastSeen: null,
    transport: "upgrade", since: null, webOnHub: true, hubVersion: "0.4.0", ...(configured === undefined ? {} : { preview: configured }),
  } satisfies HubPresence,
} as unknown as AuthState);

const realFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const { pathname, searchParams } = new URL(href, location.origin);
  const method = init?.method ?? "GET";
  if (!pathname.startsWith("/api/")) return realFetch(input as never, init);
  if (searchParams.get("machine") !== "aaaa1111") calls.unmarked.push(`${method} ${pathname}`);
  if (pathname === `/api/tasks/${TASK}/free-workflow/preview` && method === "POST") {
    calls.starts += 1;
    mode = "proxied";
    return reply(preview());
  }
  if (pathname === `/api/tasks/${TASK}/free-workflow/preview` && method === "DELETE") {
    calls.stops += 1;
    mode = "off";
    return reply({ stopped: true });
  }
  if (pathname === `/api/tasks/${TASK}/preview`) {
    return reply(searchParams.get("launch") === "1"
      ? { kind: "free", reason: "", directory: "/task", steps: [], configured: null, truncated: false, candidates: [] } : preview());
  }
  if (pathname === `/api/tasks/${TASK}/annotation-batches`) return reply([]);
  if (pathname === `/api/tasks/${TASK}/free-workflow`) {
    return reply({
      taskId: TASK, selectedReviewerId: null, stateVersion: Date.now(), workspaceHead: "abc1234", workspaceDirty: false,
      reviewReservation: { armed: false, reviewerId: null, checkMode: null, retryLimit: null, note: null, override: null, runId: null },
      preview: preview(), executions: [], reviews: [],
    });
  }
  return reply({});
};

const configured = query.get("preview");
setHubView(authState(configured === null ? undefined : configured === "1"));
Object.assign(window, { __stage: { calls, configure: (on: boolean) => setHubView(authState(on)) } });

const task = {
  id: TASK, projectId: "P1", title: TASK, body: "", status: "done", stage: "implemented", mode: "single", workflowMode: "free",
  parentId: null, reviewOf: null, archived: false, labels: [], agentType: "claude",
  createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
} as unknown as Task;

function Fixture() {
  const [notices, setNotices] = useState<string[]>([]);
  const notify = useCallback((message: string) => setNotices((all) => [...all, message]), []);
  const tabs = usePreviewTab([{ id: PREVIEW_TAB, title: "预览指正", icon: null, render: () => null }], true);
  return (
    <main style={{ display: "flex", height: "100vh", flexDirection: "column" }}>
      <FreeWorkflowToolbar task={task} notify={notify} />
      <pre data-testid="notices" style={{ margin: 0, whiteSpace: "pre-wrap" }}>{notices.join("\n")}</pre>
      <div data-testid="pane" style={{ position: "relative", display: "flex", minHeight: 0, flex: 1 }}>
        {tabs.length > 0 && <PreviewPane taskId={TASK} preview={{ open: true, onOpen: () => {}, onClose: () => {} }} />}
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <AuthContext.Provider value={{ state: authState(undefined), refresh: async () => true }}>
    <DraftProvider><Fixture /></DraftProvider>
  </AuthContext.Provider>,
);
