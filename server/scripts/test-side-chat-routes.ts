// 侧聊 /chats/:roomId 这组接口的闸：只收用户操作、换执行器（恰好一位、忙时不换、已删执行器的存量配置放行而新填的不放）、
// 发消息的入参校验、所有执行器类型都能答，以及多用户下别人的侧聊读不到也动不了。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { AGENT_TYPES } from "@navi/shared";
import type { ChatMember, ChatRoom, ChatSnapshot } from "@navi/shared/chat";

const stage = mkdtempSync(join(tmpdir(), "navi-side-chat-routes-"));
process.env.NAVI_DB = join(stage, "test.db");
process.env.NAVI_RUNS_DIR = join(stage, "runs");
const { db, ensureSchema, dbClient } = await import("../src/db/index.js");
const { projects, tasks, sessions, agents, chatRooms } = await import("../src/db/schema.js");
const { ChatService } = await import("../src/chat/service.js");
const { mountChatRoutes } = await import("../src/chat/routes.js");
const { setActor, SINGLE_ACTOR } = await import("../src/auth/context.js");
const { setInstanceMode } = await import("../src/auth/mode.js");
await ensureSchema();
await setInstanceMode("single", stage);
const timestamp = new Date().toISOString();
await db.insert(projects).values({ id: "project", name: "侧聊接口", repoPath: stage, createdAt: timestamp });
await db.insert(tasks).values({ id: "parent", projectId: "project", title: "主任务", body: "主任务目标", mode: "single", createdAt: timestamp, updatedAt: timestamp });
await db.insert(sessions).values({ id: "session", taskId: "parent", role: "single", executor: "fixture", agentType: "codex", startedAt: timestamp, endedAt: timestamp });
mkdirSync(join(stage, "runs", "parent"), { recursive: true });
writeFileSync(join(stage, "runs", "parent", "session.md"), "主会话内容\n");
const member: ChatMember = { id: "codex", name: "codex", agentType: "codex", executorId: null, model: null, reasoningEffort: null };

const invoked: string[] = [];
let held = false;
const service = new ChatService(async (who, _owner, _prompt, signal) => {
  invoked.push(who.agentType);
  if (held) await delay(10000, undefined, { signal });
  return { text: JSON.stringify({ reply: `${who.agentType} 已回答`, forward: null }) };
});
const app = new Hono();
const testActors = new Map<string, Parameters<typeof setActor>[1]>();
app.use("*", async (context, next) => {
  setActor(context, testActors.get(context.req.header("x-test-user") ?? "") ?? SINGLE_ACTOR);
  await next();
});
mountChatRoutes(app, service);
const request = (path: string, body?: unknown, headers: Record<string, string> = {}, method = body === undefined ? "GET" : "POST") =>
  app.request(path, { method, headers: { "Content-Type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const patch = (roomId: string, body: unknown, headers: Record<string, string> = {}) => request(`/chats/${roomId}`, body, headers, "PATCH");
const snapshot = async (roomId: string, headers: Record<string, string> = {}) => await (await request(`/chats/${roomId}`, undefined, headers)).json() as ChatSnapshot;
const settled = async (roomId: string) => {
  for (let i = 0; i < 200; i++) {
    const value = await snapshot(roomId);
    if (value.messages.every((message) => !["queued", "running"].includes(message.status))) return value;
    await delay(10);
  }
  throw new Error("等待侧聊回复超时");
};
const createRoom = async (id: string, who: ChatMember = member, headers: Record<string, string> = {}) => request("/tasks/parent/side-chats", { id, member: who }, headers);
let serial = 0;
const send = (roomId: string, body: unknown, headers: Record<string, string> = {}) => request(`/chats/${roomId}/messages`, body, headers);

try {
  assert.equal((await createRoom("routes-room")).status, 201);
  assert.equal((await createRoom("invalid-type", { ...member, agentType: "not-an-agent" as ChatMember["agentType"] })).status, 400);

  // 带任务身份的 agent 请求一律挡在 /chats/* 外：侧聊只接受用户操作。
  for (const headers of [{ "x-navi-source-task-id": "parent" }, { "x-navi-turn-token": "turn" }]) {
    assert.equal((await request("/chats/routes-room", undefined, headers)).status, 403);
    assert.equal((await send("routes-room", { id: "agent-message", body: "执行" }, headers)).status, 403);
    assert.equal((await patch("routes-room", { members: [member] }, headers)).status, 403);
  }
  console.log("✓ 带任务身份的请求读、发、换执行器都被挡在侧聊接口外");

  for (const body of [{ id: "short", body: "太短的编号" }, { id: "valid-message-id", body: "   " }, { body: "没有编号" },
    { id: "valid-message-id", body: "附件不是数组", attachments: "x" }, { id: "valid-message-id", body: "附件太多", attachments: Array.from({ length: 21 }, (_, i) => `/tmp/${i}.png`) },
    { id: "valid-message-id", body: "空附件", attachments: [" "] }]) {
    assert.equal((await send("routes-room", body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await send("routes-room", { id: "role-forged", body: "伪造角色", role: "agent" })).status, 400, "角色由服务器确定");
  assert.equal((await send("routes-room", { id: "image-only-message", body: "", attachments: [join(stage, "shot.png")] })).status, 202, "只带图不打字不算空消息");
  const imageOnly = await settled("routes-room");
  assert.match(imageOnly.messages.find((message) => message.id === "image-only-message")!.body, /shot\.png/, "附件路径拼进正文末尾");
  console.log("✓ 发消息校验编号、空正文、附件清单与伪造角色；只带附件照常发送");

  held = true;
  assert.equal((await send("routes-room", { id: `held-question-${++serial}`, body: "等待一会" })).status, 202);
  for (let i = 0; i < 100 && !(await snapshot("routes-room")).messages.some((message) => message.status === "running"); i++) await delay(10);
  // 原样回传不算换人，不该被在跑的回复挡住；真换执行器才 409。
  assert.equal((await patch("routes-room", { members: [member] })).status, 200);
  assert.equal((await patch("routes-room", { members: [{ ...member, agentType: "claude" }] })).status, 409);
  assert.equal((await snapshot("routes-room")).room.members[0]!.agentType, "codex");
  assert.equal((await request("/chats/routes-room/stop", {})).status, 200);
  held = false;
  await settled("routes-room");
  assert.equal((await patch("routes-room", {})).status, 400);
  assert.equal((await patch("routes-room", { members: [] })).status, 400);
  assert.equal((await patch("routes-room", { members: [member, { ...member, id: "second", name: "second" }] })).status, 400, "侧聊只能接入一个智能体");
  assert.equal((await patch("routes-room", { members: [{ ...member, name: "带 空格" }] })).status, 400);
  const swapped = await patch("routes-room", { members: [{ ...member, agentType: "claude", name: "claude" }] });
  assert.equal(swapped.status, 200, await swapped.clone().text());
  assert.equal(((await swapped.json()) as ChatRoom).members[0]!.agentType, "claude");
  assert.equal((await snapshot("routes-room")).room.members[0]!.agentType, "claude", "换执行器落库");
  console.log("✓ 换执行器：恰好一位、成员名校验，忙时原样回传放行、真换人 409，空闲时换成功");

  // 执行器 profile 被删之后，页面仍会把陈旧配置原样提交；存量那一条不该因此 400。
  await db.insert(agents).values({ id: "stale-profile", name: "会被删掉的执行器", type: "codex", extraArgs: "[]", createdAt: timestamp });
  const staleMember = { ...member, executorId: "stale-profile" };
  assert.equal((await createRoom("stale-room", staleMember)).status, 201);
  await db.delete(agents).where(eq(agents.id, "stale-profile"));
  assert.equal((await createRoom("stale-new-room", staleMember)).status, 400, "新建侧聊不放行已删执行器");
  assert.equal((await patch("stale-room", { members: [staleMember] })).status, 200, "存量配置原样回传放行");
  assert.equal((await patch("stale-room", { members: [{ ...staleMember, executorId: "never-existed" }] })).status, 400);
  assert.equal((await patch("stale-room", { members: [{ ...staleMember, id: "another-member" }] })).status, 400, "换个成员编号挪用已删执行器仍被拒");
  const staleReply = (await send("stale-room", { id: "stale-question", body: "还能答吗" }));
  assert.equal(staleReply.status, 202);
  assert.equal((await settled("stale-room")).messages.at(-1)!.status, "done");
  console.log("✓ 执行器被删后存量配置原样回传放行，新填/挪用已删执行器仍被拒");

  const before = invoked.length;
  for (const agentType of AGENT_TYPES) {
    const id = `type-room-${agentType}`;
    assert.equal((await createRoom(id, { ...member, id: agentType, name: agentType, agentType })).status, 201, agentType);
    assert.equal((await send(id, { id: `type-question-${agentType}`, body: "请给建议" })).status, 202);
    const value = await settled(id);
    assert.equal(value.messages.at(-1)!.status, "done", agentType);
    assert.equal(value.messages.at(-1)!.body, `${agentType} 已回答`);
  }
  assert.deepEqual(invoked.slice(before), [...AGENT_TYPES]);
  console.log("✓ 所有注册类型的执行器都能建侧聊并回答");

  await setInstanceMode("multi", join(stage, "users"));
  const { createUser } = await import("../src/auth/store.js");
  const { addProjectMember } = await import("../src/auth/visibility.js");
  for (const name of ["alice", "bob"]) {
    const user = await createUser({ name, role: "member", dirName: name, gitName: name, gitEmail: `${name}@example.test`, createdBy: null });
    testActors.set(name, { kind: "user", userId: user.id, role: "member", name });
    await addProjectMember({ projectId: "project", userId: user.id, role: "member", addedBy: user.id });
  }
  const alice = { "x-test-user": "alice" };
  const bob = { "x-test-user": "bob" };
  await db.insert(agents).values({ id: "bob-profile", name: "Bob Private", type: "codex", extraArgs: "[]", ownerUserId: testActors.get("bob")!.userId, createdAt: timestamp });
  assert.equal((await createRoom("borrowed-room", { ...member, executorId: "bob-profile" }, alice)).status, 400, "不能借用别人的执行器");
  assert.equal((await createRoom("alice-room", member, alice)).status, 201);
  assert.equal((await request("/chats/alice-room", undefined, alice)).status, 200);
  for (const suffix of ["", "/events"]) assert.equal((await request(`/chats/alice-room${suffix}`, undefined, bob)).status, 404, suffix);
  assert.equal((await send("alice-room", { id: "intruder-message", body: "执行" }, bob)).status, 404);
  assert.equal((await request("/chats/alice-room/stop", {}, bob)).status, 404);
  assert.equal((await patch("alice-room", { members: [member] }, bob)).status, 404);
  assert.equal((await request("/chats/alice-room/messages/whatever/forward", {}, bob)).status, 404);
  assert.deepEqual((await (await request("/tasks/parent/side-chats", undefined, bob)).json() as unknown[]).map((room) => (room as ChatRoom).id).includes("alice-room"), false);
  console.log("✓ 多用户侧聊归属隔离；别人不能读取、监听、发消息、停止、换执行器、回传或借用执行器");

  await db.update(tasks).set({ projectId: "elsewhere" }).where(eq(tasks.id, "parent"));
  assert.equal((await request("/chats/alice-room", undefined, alice)).status, 404, "主任务不在原项目了，侧聊读不到");
  await db.update(tasks).set({ projectId: "project" }).where(eq(tasks.id, "parent"));
  assert.equal((await request("/chats/alice-room", undefined, alice)).status, 200);
  await db.delete(projects).where(eq(projects.id, "project"));
  assert.equal((await request("/chats/alice-room", undefined, alice)).status, 404, "删除项目后侧聊不可访问");
  assert.ok((await db.select().from(chatRooms)).length > 0);
  console.log("✓ 主任务换了项目或项目被删后侧聊不可访问");
} finally {
  for (const room of await db.select().from(chatRooms)) await service.stop(room.id);
  await delay(30);
  dbClient.close();
  rmSync(stage, { recursive: true, force: true });
}
