// Bot 的 HTTP 接口（docs/bots.md §7「新建与设置」）。
//
//   GET    /bots                    我名下的 Bot
//   POST   /bots                    新建（名字必填；头像、人设、执行器、派活默认、可见项目选填）
//   GET    /bots/avatar-seeds       一批生成头像的种子（「换一批」= 再要一批）
//   GET    /bots/:id                单个
//   PATCH  /bots/:id                改设置（含暂停）
//   DELETE /bots/:id                删除：对话、家目录、记忆、上下文切口、账本及之后挂上来的定时一起删，派过的任务保留（来源灰显）
//   GET    /bots/:id/ledger         账本（§6），?day= 或 ?since=&until=（YYYY-MM-DD，缺省今天），按时间先后
//   GET    /bots/:id/last-line      对话里最后说的一句（侧栏对话入口那一行）
//   GET    /bots/:id/dispatched     它派过的任务按天分组（§7 Bot 侧栏），?since=&until= 同上、缺省不限；新的在前，归档的不列
//   /bots/:id/schedules…             定时（§5），见 bot/schedule-routes.ts
//   /bots/:id/memory…               记忆（bot/memory-routes.ts）
//   上下文与聊天记录（压缩、清空、搜索）见 bot/context-routes.ts
//
// 对话本身就是 `taskId` 那条任务：发消息、待发送、停止、读会话都走任务那套接口。
// Bot 私有（§8）：只有主人看得见、改得了；别人一律当不存在（404）。只认账号本人 —— 回合凭证、飞书转述都不行。
import { rmSync } from "node:fs";
import { resolve, sep } from "node:path";
import { and, desc, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { botAvatarSeeds, type BotCreateInput, type BotDispatchedDay, type BotPatchInput } from "@navi/shared/bot";
import type { TaskListItem } from "@navi/shared";
import { localDay } from "@navi/shared/retro";
import { db } from "../db/index.js";
import { bots, botTombstones, tasks } from "../db/schema.js";
import { actorOf, isAccountHolder, ownerIdOf } from "../auth/context.js";
import { canSeeProject } from "../auth/visibility.js";
import { enrichTasks, toTaskListItem } from "../task-store.js";
import { deleteBotLedger, readBotLedger } from "./ledger.js";
import { deleteBotReplyNotices } from "./notify.js";
import { deleteBotWakes } from "./wake.js";
import { deleteBotInputTargets } from "./turn-target.js";
import { ledgerRange } from "./turn-routes.js";
import { deleteProjectCascade } from "../project-delete.js";
import { agyStateDir } from "../executors/agy-confine.js";
import { BOTS_DIR } from "../paths.js";
import { BotInputError, botView, createBot, publishBotsChanged, updateBot } from "./store.js";
import { invalidateBotIndex, ownBot } from "./registry.js";
import { mountBotContextRoutes } from "./context-routes.js";
import { lastConversationLine } from "./context-record.js";
import { deleteBotContext } from "./context-store.js";
import { mountBotMemoryRoutes } from "./memory-routes.js";
import { deleteBotWithMemory } from "./memory-store.js";

const NOT_FOUND = { error: "Bot 不存在" };

const inputError = (error: unknown) => error instanceof BotInputError ? { body: { error: error.message }, status: error.status } : null;

export function mountBotRoutes(api: Hono): void {
  // 上下文与聊天记录那几条先挂：`/bots/self/…` 得排在 `/bots/:id/…` 前面。
  mountBotContextRoutes(api);

  api.get("/bots", async (c) => {
    const actor = actorOf(c);
    if (!isAccountHolder(actor)) return c.json([]);
    const owner = ownerIdOf(actor);
    const rows = (await db.select().from(bots)).filter((row) => row.ownerUserId === owner)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return c.json(await Promise.all(rows.map(botView)));
  });

  api.post("/bots", async (c) => {
    const actor = actorOf(c);
    if (!isAccountHolder(actor)) return c.json({ error: "只有账号本人能建 Bot" }, 403);
    const body = await c.req.json<BotCreateInput>().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "请求体要是 JSON 对象" }, 400);
    try {
      return c.json(await botView(await createBot(actor, body)), 201);
    } catch (error) {
      const mapped = inputError(error);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw error;
    }
  });

  api.get("/bots/avatar-seeds", (c) => {
    const count = Math.min(Math.max(Number(c.req.query("count")) || 8, 1), 24);
    return c.json({ seeds: botAvatarSeeds(count) });
  });

  api.get("/bots/:id", async (c) => {
    const row = await ownBot(actorOf(c), c.req.param("id"));
    return row ? c.json(await botView(row)) : c.json(NOT_FOUND, 404);
  });

  api.patch("/bots/:id", async (c) => {
    const actor = actorOf(c);
    const row = await ownBot(actor, c.req.param("id"));
    if (!row) return c.json(NOT_FOUND, 404);
    const body = await c.req.json<BotPatchInput>().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "请求体要是 JSON 对象" }, 400);
    try {
      return c.json(await botView(await updateBot(actor, row, body)));
    } catch (error) {
      const mapped = inputError(error);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw error;
    }
  });

  api.delete("/bots/:id", async (c) => {
    const row = await ownBot(actorOf(c), c.req.param("id"));
    if (!row) return c.json(NOT_FOUND, 404);
    // 对话就是隐藏项目里那条任务：跟删项目同一份级联（会话、待发送、哨兵、定时都在里面），在跑就先别删。
    // 派出去的任务在别的项目里，不受影响（它们的来源指向一条不在了的任务，界面据此灰显）。
    const result = await deleteProjectCascade(row.projectId);
    if (!result.ok) {
      const error = result.status === 409 ? "Bot 正在回答，先停下再删" : result.body.error;
      return c.json({ ...result.body, error }, result.status);
    }
    // 派过的任务还指着那条对话：留下名字和头像，来源据此灰显（bot/source.ts）。
    await db.insert(botTombstones).values({
      taskId: row.taskId, botId: row.id, ownerUserId: row.ownerUserId, name: row.name, avatar: row.avatar, deletedAt: new Date().toISOString(),
    }).onConflictDoNothing();
    // Bot 这一行和它的记忆同一笔删：还在等模型的「记住」落库时看到 Bot 不在了就拒（memory-store.ts）。
    await deleteBotWithMemory(row.id);
    await deleteBotLedger(row.id);
    await deleteBotWakes(row.id);
    await deleteBotReplyNotices(row.taskId);
    await deleteBotInputTargets(row.id);
    await deleteBotContext(row.id);
    await invalidateBotIndex();
    publishBotsChanged(row);
    // 只删 BOTS_DIR 底下的：这一列要是被改坏了，宁可留下一个目录也不误删别处。
    if (resolve(row.homeDir).startsWith(resolve(BOTS_DIR) + sep)) {
      for (const dir of [row.homeDir, agyStateDir(row.homeDir)]) rmSync(dir, { recursive: true, force: true });
    }
    return c.json({ deleted: true });
  });

  api.get("/bots/:id/ledger", async (c) => {
    const row = await ownBot(actorOf(c), c.req.param("id"));
    if (!row) return c.json(NOT_FOUND, 404);
    const range = ledgerRange(c);
    if ("error" in range) return c.json(range, 400);
    // 主人后来看不见了的项目上的那几笔不列（同任务列表的口径）；记忆、定时不挂项目，照列。
    const entries = await readBotLedger(row.id, range);
    const visible = new Map<string, boolean>();
    for (const projectId of new Set(entries.flatMap((entry) => entry.projectId ? [entry.projectId] : []))) {
      visible.set(projectId, await canSeeProject(actorOf(c), projectId));
    }
    return c.json(entries.filter((entry) => !entry.projectId || visible.get(entry.projectId)));
  });

  api.get("/bots/:id/last-line", async (c) => {
    const row = await ownBot(actorOf(c), c.req.param("id"));
    if (!row) return c.json(NOT_FOUND, 404);
    return c.json(await lastConversationLine(row.taskId));
  });

  api.get("/bots/:id/dispatched", async (c) => {
    const actor = actorOf(c);
    const row = await ownBot(actor, c.req.param("id"));
    if (!row) return c.json(NOT_FOUND, 404);
    const range = ledgerRange(c);
    if ("error" in range) return c.json(range, 400);
    const rows = await db.select().from(tasks)
      .where(and(eq(tasks.dispatchedBy, row.taskId), eq(tasks.archived, false))).orderBy(desc(tasks.createdAt));
    const inRange = rows.filter((task) => {
      const day = localDay(task.createdAt);
      return (!range.since || day >= range.since) && (!range.until || day <= range.until);
    });
    // 主人后来失去了某个项目的权限：那几条不列（同任务列表的口径）。
    const visible = (await Promise.all(inRange.map(async (task) => await canSeeProject(actor, task.projectId) ? task : null)))
      .filter((task): task is (typeof rows)[number] => !!task);
    const days: BotDispatchedDay<TaskListItem>[] = [];
    for (const task of (await enrichTasks(visible)).map(toTaskListItem)) {
      const day = localDay(task.createdAt);
      if (days.at(-1)?.day !== day) days.push({ day, tasks: [] });
      days.at(-1)!.tasks.push(task);
    }
    return c.json(days);
  });

  mountBotMemoryRoutes(api);
}
