import type { ChatMember, ChatRoom, ChatSnapshot } from "@navi/shared/chat";
import { request } from "../lib/apiClient.ts";

const json = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

// 侧聊的端点（server/src/chat/side-routes.ts 与 routes.ts）。聊天引擎只服务侧聊，所以房间的读写都在这一份里。
export const sideChatApi = {
  sideChats: (taskId: string) => request<ChatRoom[]>(`/tasks/${encodeURIComponent(taskId)}/side-chats`),
  createSideChat: (taskId: string, member: ChatMember, id: string) => request<ChatRoom>(`/tasks/${encodeURIComponent(taskId)}/side-chats`, json({ member, id })),
  /** 换答这场侧聊的执行器：成员只有一位，整份替换。 */
  update: (roomId: string, members: ChatMember[]) => request<ChatRoom>(`/chats/${roomId}`, json({ members }, "PATCH")),
  snapshot: (roomId: string) => request<ChatSnapshot>(`/chats/${roomId}`),
  send: (roomId: string, body: string, id: string, attachments?: string[]) => request<ChatSnapshot>(`/chats/${roomId}/messages`, json({ body, id, attachments })),
  stop: (roomId: string) => request<ChatSnapshot>(`/chats/${roomId}/stop`, json({})),
  forward: (roomId: string, messageId: string) => request<ChatSnapshot>(`/chats/${roomId}/messages/${messageId}/forward`, json({})),
};
