// 侧聊的接口。建、列在任务下面（side-routes.ts），一场侧聊建好之后的读、发、停、换执行器、回传走 /chats/:roomId。
import { and, eq, inArray } from "drizzle-orm";
import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { db } from "../db/index.js";
import { chatRooms, chatMessages } from "../db/schema.js";
import { actorOf } from "../auth/context.js";
import { attachmentsPrompt } from "../util.js";
import { chatService, roomMessages, toRoom, type ChatService, type RoomRow } from "./service.js";
import { chatContextStatus } from "./context-store.js";
import { visibleRoom, isHumanRequest, parseMembers } from "./route-access.js";
import { mountSideChatRoutes } from "./side-routes.js";
import { forwardSideAnswer } from "./side-delivery.js";

async function snapshot(room: RoomRow) {
  return { room: toRoom(room), messages: await roomMessages(room.id), context: await chatContextStatus(room.id) };
}

export function mountChatRoutes(api: Hono, service: ChatService = chatService) {
  mountSideChatRoutes(api);
  api.use("/chats/*", async (c, next) => {
    if (!isHumanRequest(c)) return c.json({ error: "侧聊只接受用户操作。" }, 403);
    await next();
  });
  api.get("/chats/:roomId", async (c) => {
    const room = await visibleRoom(c);
    return room ? c.json(await snapshot(room)) : c.json({ error: "side chat not found" }, 404);
  });
  // 换答这场侧聊的执行器。侧聊随主任务删除（deleteTaskSideChats），这里不开删除和改名。
  api.patch("/chats/:roomId", async (c) => {
    const room = await visibleRoom(c);
    if (!room) return c.json({ error: "side chat not found" }, 404);
    const body = await c.req.json();
    if (body.members === undefined) return c.json({ error: "请提供要换成的智能体。" }, 400);
    try {
      const parsed = await parseMembers(body.members, c, toRoom(room).members);
      if (parsed.length !== 1) throw new Error("侧聊只能接入一个智能体。");
      const members = JSON.stringify(parsed);
      // 原样回传不算换人，不该被在跑的回复挡住。
      if (members !== room.members) {
        const busy = await db.select({ id: chatMessages.id }).from(chatMessages).where(and(eq(chatMessages.roomId, room.id), inArray(chatMessages.status, ["queued", "running"]))).limit(1);
        if (busy.length || (await chatContextStatus(room.id)).status === "compacting") return c.json({ error: "请等待回复或历史整理结束，或停止回复后再换智能体。" }, 409);
        await db.update(chatRooms).set({ members }).where(eq(chatRooms.id, room.id));
      }
      return c.json(toRoom({ ...room, members }));
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : "智能体配置无效" }, 400); }
  });
  api.post("/chats/:roomId/messages", async (c) => {
    const room = await visibleRoom(c);
    if (!room) return c.json({ error: "side chat not found" }, 404);
    const body = await c.req.json();
    // 不设字数上限（用户 2026-09-21 指定：和主会话一样）——主会话的 /reply 也不限长，侧聊的一条消息里常常整段带着
    // 主会话选文的引用。粘贴进来的图片/文件跟主会话同一条路：附件本身早已经上传落盘（/uploads），这里收到的只是
    // 路径清单，由 attachmentsPrompt 拼成正文末尾那段固定文本——agent 只认文本，读端（shared 的 parseAttachmentText）
    // 再把这段摘回来变成缩略图。
    const attachments = body.attachments as unknown;
    if (attachments !== undefined && (!Array.isArray(attachments) || attachments.length > 20
      || attachments.some((path) => typeof path !== "string" || !path.trim() || path.length > 1000))) {
      return c.json({ error: "附件清单无效。" }, 400);
    }
    const paths = (attachments as string[] | undefined) ?? [];
    // 只带图不打字是常态（「看看这张截图」），所以正文空但有附件时不算空消息。
    if (typeof body.body !== "string" || (!body.body.trim() && !paths.length) || typeof body.id !== "string" || !/^[\w-]{8,80}$/u.test(body.id)) return c.json({ error: "消息不能为空，并需有效消息编号。" }, 400);
    if (body.role !== undefined) return c.json({ error: "角色由服务器确定。" }, 400);
    try {
      await service.send(room, body.body.trim() + attachmentsPrompt(paths), body.id, actorOf(c).name);
      return c.json(await snapshot(room), 202);
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : "消息发送失败" }, 409); }
  });
  api.post("/chats/:roomId/stop", async (c) => {
    const room = await visibleRoom(c);
    if (!room) return c.json({ error: "side chat not found" }, 404);
    await service.stop(room.id);
    return c.json(await snapshot(room));
  });
  api.post("/chats/:roomId/messages/:messageId/forward", async (c) => {
    const room = await visibleRoom(c);
    if (!room) return c.json({ error: "side chat not found" }, 404);
    try {
      await forwardSideAnswer(room, c.req.param("messageId"));
      return c.json(await snapshot(room));
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : "发给主任务失败" }, 409); }
  });
  api.get("/chats/:roomId/events", async (c) => {
    if (!await visibleRoom(c)) return c.json({ error: "side chat not found" }, 404);
    return streamSSE(c, async (stream) => {
      let previous = "";
      while (!stream.aborted) {
        const room = await visibleRoom(c);
        if (!room) { await stream.writeSSE({ event: "revoked", data: "{}" }); break; }
        const data = JSON.stringify(await snapshot(room));
        if (data !== previous) { await stream.writeSSE({ event: "snapshot", data }); previous = data; }
        else await stream.writeSSE({ event: "ping", data: "{}" });
        await stream.sleep(1000);
      }
    });
  });
}
