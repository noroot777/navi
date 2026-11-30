// 工作区壳从地址栏认出「现在开着什么」：项目、任务、设置那一节、主区开着哪一页（`?view=`）。
// 写回地址栏在 WorkspaceShell 里（它手上才有全部状态）；后退 / 前进时同样从这里重读。
import type { ComposerDraft } from "../composer/TaskComposerPanel.tsx";
import { parseSettingsSection } from "../settings/sections.ts";

// `review` 是审查（验收台的那一格），工作回顾因此叫 `retro`。
type ContextView = "git" | "review" | "settings" | "palette" | "notes" | "create" | "chat" | "assistant" | "retro";
const CONTEXT_VIEWS: readonly ContextView[] = ["git", "review", "settings", "palette", "notes", "create", "chat", "assistant", "retro"];
// 新建任务不再分模式：老链接里的 `mode=team` / `mode=duet` 一律打开普通的新建框（正文在草稿库里，一个字不丢）。
export type ComposerState = { draft?: ComposerDraft | null };
export type AssistantOrigin = "chat" | "workspace" | { kind: "composer"; composer: ComposerState };

export function readUrlSelection() {
  const params = new URLSearchParams(window.location.search);
  const settings = parseSettingsSection(params.get("settings"));
  const rawView = params.get("view");
  const view = CONTEXT_VIEWS.find((candidate) => candidate === rawView) ?? null;
  const assistantOrigin: AssistantOrigin | null = view !== "assistant" ? null
    : params.get("from") === "chat" ? "chat"
    : params.get("from") === "composer" ? { kind: "composer", composer: {} } : "workspace";
  return { projectId: params.get("project"), taskId: params.get("task"), settings, view, noteId: params.get("note"), assistantOrigin };
}
