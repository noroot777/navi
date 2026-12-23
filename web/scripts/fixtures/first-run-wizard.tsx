// 首启向导体检台：假后端给一台「装了一堆 CLI」的机器，断言在 test-first-run-wizard.mjs。
//
// 数据往**难看**里给：名字最长的那几家、一家要先升级、一家注册完接不上 MCP（原因里带着一段
// 要照抄的配置）—— 折行和互相挤压只在这种机器上看得见，两家 CLI 的机器怎么排都好看。
//
// 页面参数：`?seeded` = 供应商、执行器、项目都已经有了；不带就是刚装完的空机器。
import { createRoot } from "react-dom/client";
import type { AgentExecutorProfile, LlmProvider, ProjectView } from "@navi/shared";
import "../../src/styles/global.css";
import { AuthContext } from "../../src/auth/authContext.ts";
import { FirstRunWizard } from "../../src/onboarding/FirstRunWizard.tsx";

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const seeded = new URLSearchParams(location.search).has("seeded");
const at = "2026-12-01T00:00:00.000Z";

const provider = (id: string, name: string, protocol: LlmProvider["protocol"], hasKey: boolean): LlmProvider => ({
  id, name, protocol, hasKey, baseUrl: `https://${id}.a-rather-long-relay-hostname.example.com`, model: "",
  protocolConversionEnabled: false, modelListMode: "api", pinnedModels: [], context1mModels: [], createdAt: at,
});
const providers = seeded
  ? [provider("relay", "公司自建中转站（名字写得很长的那种）", "anthropic", true), provider("backup", "备用", "openai", false)]
  : [];

const cli = (key: string, name: string, version: string, extra: Record<string, unknown> = {}) => ({
  key, type: key, name, version, bin: key, bins: [key], available: true, path: `/opt/homebrew/bin/${key}`,
  description: "", docsUrl: "", installCommand: "", resident: false, ...extra,
});
const clis = [
  cli("claude", "Claude Code", "2.1.283 (Claude Code)"),
  cli("codex", "Codex CLI", "codex-cli 0.147.2", {
    versionWarning: "Codex CLI 0.147.x 有已知工具注册/恢复异常，可能把终端调用路由到错误工具。请运行 npm install -g @openai/codex，升级到 0.148.0 或更高版本。",
  }),
  cli("copilot", "GitHub Copilot CLI", "GitHub Copilot CLI 1.0.71-2 (build 20261201.3)"),
  cli("antigravity", "Antigravity CLI", "1.1.8"),
  cli("grok", "Grok Build", "grok 0.2.93 (f00f96316d4b)", { platformNote: "需要先装 Git for Windows，否则起不来。" }),
  cli("opencode", "OpenCode", "1.19.3"),
  { ...cli("kimi", "Kimi Code CLI", ""), available: false, path: null, version: null },
];

const MCP_DETAIL = "配置里没有 Navi MCP 登记，这个执行器交不了卷。要手工接的话，把这段加到 /Users/someone/.grok/config.toml 末尾：\n[mcp_servers.navi]\ncommand = \"node\"\nargs = [\"/Users/someone/code/navi/mcp/dist/index.js\"]";
const profile = (type: AgentExecutorProfile["type"], isDefault: boolean): AgentExecutorProfile => ({
  id: `agent-${type}`, name: `${type}@local`, type, isDefault, providerId: null,
  naviMcp: type === "grok" ? { state: "missing", detail: MCP_DETAIL } : { state: "connected", detail: null },
});
const profiles = seeded ? [profile("claude", true), profile("grok", true)] : [];

const projects = seeded
  ? ["navi", "一个名字写得很长的项目，长到足以把这一行撑开"].map((name, index) => ({
    id: `p-${index}`, name, repoPath: `/Users/someone/code/a-rather-long-repository-path/with/more/segments/${index}`,
    workflowId: null, useWorktreeDefault: true, previewCommand: null, createdAt: at, myRole: "admin",
    health: { exists: true, isRepo: true, dirty: false, branch: "main" },
  }) as unknown as ProjectView)
  : [];

window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const { pathname } = new URL(href, location.origin);
  const method = init?.method ?? "GET";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
  if (pathname === "/api/llm-providers") return reply(providers);
  if (pathname === "/api/projects") return reply(projects);
  if (pathname === "/api/agents/catalog") return reply(clis);
  if (pathname === "/api/agents/detect") return reply([]);
  // OpenCode 一定注册不上：提示会不会盖住「下一步」，要有一条真报错才量得到。
  if (pathname === "/api/agents" && method === "POST" && body.type === "opencode") {
    return reply({ error: "注册失败：这个 CLI 的版本认不出来，请确认它能在终端里正常启动后再试一次。" }, 500);
  }
  if (pathname === "/api/agents" && method === "POST") return reply(profile(body.type, body.isDefault));
  if (pathname === "/api/agents") return reply(profiles);
  if (pathname.startsWith("/api/agents/") && method === "PATCH") {
    const row = profiles.find((candidate) => pathname.endsWith(candidate.id));
    return reply({ ...row, ...body });
  }
  if (pathname === "/api/host") return reply({ platform: "darwin", sep: "/", home: "/Users/someone", canPickDirectory: false });
  return reply({});
};

const state = {
  mode: "single" as const, needsSetup: false, needsAccessKey: false, needsOnboarding: true,
  user: null, rootDir: null, homeDir: null,
};

document.documentElement.dataset.windowSize = "setup";
createRoot(document.getElementById("root")!).render(
  <AuthContext.Provider value={{ state: state as never, refresh: async () => true }}>
    <FirstRunWizard onDone={async () => true} />
  </AuthContext.Provider>,
);
