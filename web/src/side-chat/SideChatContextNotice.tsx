import type { ChatContextStatus } from "@navi/shared/chat";

// 侧聊历史长了会被整理成摘要：整理中、失败、停下、已整理这几档各说一句，跟「连接中」同一行样式。
export function SideChatContextNotice({ context }: { context?: ChatContextStatus }) {
  if (!context) return null;
  const text = context.status === "compacting" ? "正在整理较早的历史，近期消息与原文会保留。"
    : context.status === "failed" ? `历史整理失败，原文已保留。${context.error ?? "请稍后重试。"}`
    : context.status === "stopped" ? context.error ?? "历史整理已停止，下次提问时按需继续。"
    : context.hasSummary ? "较早历史已整理为摘要，近期消息保留原文。" : "";
  return text ? <p className="insp-hint side-chat-status" role="status">{text}</p> : null;
}
