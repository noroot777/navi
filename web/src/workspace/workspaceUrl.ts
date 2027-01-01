// 工作区壳从地址栏认出「现在开着什么」：项目、任务、设置那一节、主区开着哪一页（`?view=`）。
// 写回地址栏在 WorkspaceShell 里（它手上才有全部状态）；后退 / 前进时同样从这里重读。
import type { ComposerDraft } from "../composer/TaskComposerPanel.tsx";
import type { readGitLocation } from "../git-workbench/navigation.ts";
import { replacePage } from "../lib/hubMachine.ts";
import { parseSettingsSection, type SettingsSection } from "../settings/sections.ts";
import type { TaskScopeKind } from "./taskScope.ts";

// `review` 是审查（验收台的那一格），工作回顾因此叫 `retro`。
// 老链接里的 `view=chat` / `view=assistant`（群聊和助手已由 Bot 取代）认不出来，按没有 view 处理。
type ContextView = "git" | "review" | "settings" | "palette" | "notes" | "create" | "retro";
const CONTEXT_VIEWS: readonly ContextView[] = ["git", "review", "settings", "palette", "notes", "create", "retro"];
// 新建任务不再分模式：老链接里的 `mode=team` / `mode=duet` 一律打开普通的新建框（正文在草稿库里，一个字不丢）。
export type ComposerState = { draft?: ComposerDraft | null };

export function readUrlSelection() {
  const params = new URLSearchParams(window.location.search);
  const settings = parseSettingsSection(params.get("settings"));
  const rawView = params.get("view");
  const view = CONTEXT_VIEWS.find((candidate) => candidate === rawView) ?? null;
  // `bot` = 窄栏上选中的那个 Bot（侧栏和主区都是它的）。跟 project 并存：project 仍是新建任务、终端落在哪的上下文。
  return { projectId: params.get("project"), botId: params.get("bot"), taskId: params.get("task"), settings, view, noteId: params.get("note") };
}

/**
 * 地址里的任务是某个 Bot 的对话（它的系统通知、外面的壳只会写 project 和 task）：改成 `?bot=`，项目上下文留着此刻这个。
 * Bot 列表还没读到、认不出来的，由 WorkspaceShell 读回那条任务时再认。
 */
export function settleBotAddress(bots: readonly { id: string; taskId: string }[], projectId: string | null) {
  const taskId = new URLSearchParams(window.location.search).get("task");
  const bot = taskId ? bots.find((item) => item.taskId === taskId) : undefined;
  if (bot) replacePage(`${window.location.pathname}?${new URLSearchParams({ ...(projectId ? { project: projectId } : {}), bot: bot.id })}`);
}

export type UrlSelection = {
  scopeKind: TaskScopeKind;
  projectId: string | null;
  botId: string | null;
  taskId: string | null;
  settingsSection: SettingsSection | null;
  git: ReturnType<typeof readGitLocation> | null;
  notes: { noteId: string | null } | null;
  retroOpen: boolean;
  /** 新建面板要有项目落脚；项目读完了却没有当前项目时不写它。 */
  composerOpen: boolean;
  paletteOpen: boolean;
  reviewOpen: boolean;
};

// 写回地址栏：主区那一页只写一个（`?view=`），排在前面的盖住后面的，跟 WorkspaceShell 的渲染顺序一致。
export function writeUrlSelection(state: UrlSelection) {
  const params = new URLSearchParams();
  if (state.scopeKind === "tasks") params.set("scope", "tasks");
  if (state.projectId) params.set("project", state.projectId);
  if (state.botId) params.set("bot", state.botId);
  if (state.taskId && !state.settingsSection) params.set("task", state.taskId);
  if (state.settingsSection) { params.set("view", "settings"); params.set("settings", state.settingsSection); }
  else if (state.git) {
    params.set("view", "git"); params.set("gitView", state.git.view || "changes");
    if (state.git.root) params.set("gitRoot", state.git.root);
    if (state.git.taskId) params.set("gitTask", state.git.taskId);
    if (state.git.ref) params.set("gitRef", state.git.ref);
  }
  else if (state.notes) { params.set("view", "notes"); if (state.notes.noteId) params.set("note", state.notes.noteId); }
  else if (state.retroOpen) params.set("view", "retro");
  else if (state.composerOpen) params.set("view", "create");
  else if (state.paletteOpen) params.set("view", "palette");
  else if (state.reviewOpen) params.set("view", "review");
  const query = params.toString();
  replacePage(query ? `${window.location.pathname}?${query}` : window.location.pathname);
}
