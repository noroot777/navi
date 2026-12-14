import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { chatRooms } from "../db/schema.js";
import { chatService, type ChatService } from "./service.js";

export async function deleteTaskSideChats(taskId: string, service: ChatService = chatService) {
  const rooms = await db.select({ id: chatRooms.id }).from(chatRooms).where(eq(chatRooms.parentTaskId, taskId));
  // 逐个走删除闸（ChatService.discard）：主任务已经要没了，侧聊在这中间收到的发送同样不该再被泵起来。
  for (const room of rooms) await service.discard(room.id);
  // 房间删除触发器清理消息与上下文；这一条兜住清理期间并发创建的房间（任务删除触发器同理）。
  await db.delete(chatRooms).where(eq(chatRooms.parentTaskId, taskId));
}
