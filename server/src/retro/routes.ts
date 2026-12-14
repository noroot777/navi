// 工作回顾的接口（界面是下一步的事，这里只给数据）。
//
//   GET  /retro/events     ?projects=a,b（缺省或 all = 看得见的全部）&from=YYYY-MM-DD&to=YYYY-MM-DD&q=搜索词
//                          &keys=k1,k2（只取这几件，不截断、不筛搜索词）
//   GET  /retro/decisions  同上的筛选，只列每日收口挑出来的关键决策
//   GET  /retro/status     整理做到哪了：排着几个、正在整理几个、历史还剩几个、上次每日收口（只数看得见的项目）、开在哪一档
//   POST /retro/flush      先把看得见的项目里还没整理的回合处理掉（不等任务空闲；暂停时不认），回当前状态
//   POST /retro/redo       { projectId, day } 重新整理某项目某一天
//   PUT  /retro/mode       { mode } 切整理档位（存的是设置 retroMode，权限同改设置：多人模式下只有实例管理员），
//                          回当前状态：带着跟档位同一刻读出来的修订号，界面靠它判新旧
//
// 项目一律先按可见性裁（auth/visibility.ts），看不见的项目当作不存在 —— 状态回执、「先处理掉」也一样，
// 别人的项目排着几个、在重整哪天、因为什么失败都不回，也催不动。变化走事件总线：
// retro.updated（按项目，event-filter 按项目可见性推）和 retro.status（只是计数）。
import { isRetroDay, RETRO_MODES, type RetroMode } from "@navi/shared/retro";
import type { Context, Hono } from "hono";
import { actorOf, authErrorResponse } from "../auth/context.js";
import { patchSettingsFor } from "../auth/personal-settings.js";
import { visibleProjectIds } from "../auth/visibility.js";
import { db } from "../db/index.js";
import { projects } from "../db/schema.js";
import { readRetroDecisions, readRetroEvents, type RetroQuery } from "./read.js";
import { requestRetroFlush, requestRetroRedo, retroStatus } from "./worker.js";

async function queryOf(c: Context): Promise<RetroQuery | { error: string }> {
  const visible = await visibleProjectIds(actorOf(c));
  // Bot 的对话不整理进工作回顾(它不是任何项目里的活)。
  const all = (await db.select({ id: projects.id, botId: projects.botId }).from(projects))
    .filter((row) => !row.botId).map((row) => row.id)
    .filter((projectId) => visible === null || visible.has(projectId));
  const raw = c.req.query("projects")?.trim();
  const projectIds = !raw || raw === "all" ? all : raw.split(",").map((s) => s.trim()).filter((projectId) => all.includes(projectId));
  const from = c.req.query("from") || undefined;
  const to = c.req.query("to") || undefined;
  if (from !== undefined && !isRetroDay(from)) return { error: "from 必须是 YYYY-MM-DD" };
  if (to !== undefined && !isRetroDay(to)) return { error: "to 必须是 YYYY-MM-DD" };
  const keys = c.req.query("keys");
  return {
    projectIds: [...new Set(projectIds)], from, to, q: c.req.query("q"),
    keys: keys === undefined ? undefined : [...new Set(keys.split(",").map((s) => s.trim()).filter(Boolean))],
  };
}

export function mountRetroRoutes(api: Hono): void {
  api.get("/retro/events", async (c) => {
    const query = await queryOf(c);
    if ("error" in query) return c.json({ error: query.error }, 400);
    return c.json(await readRetroEvents(query));
  });

  api.get("/retro/decisions", async (c) => {
    const query = await queryOf(c);
    if ("error" in query) return c.json({ error: query.error }, 400);
    return c.json(await readRetroDecisions(query));
  });

  api.get("/retro/status", async (c) => c.json(await retroStatus(await visibleProjectIds(actorOf(c)))));

  api.post("/retro/flush", async (c) => {
    const scope = await visibleProjectIds(actorOf(c));
    await requestRetroFlush(scope);
    return c.json(await retroStatus(scope));
  });

  api.put("/retro/mode", async (c) => {
    const body = await c.req.json<{ mode?: unknown }>().catch(() => null);
    const mode = body?.mode;
    if (typeof mode !== "string" || !(RETRO_MODES as readonly string[]).includes(mode)) {
      return c.json({ error: `mode 必须是 ${RETRO_MODES.join(" / ")} 之一` }, 400);
    }
    const actor = actorOf(c);
    try {
      await patchSettingsFor(actor, { retroMode: mode as RetroMode });
    } catch (error) {
      const denied = authErrorResponse(error);
      if (denied) return c.json(denied.body, denied.status);
      throw error;
    }
    return c.json(await retroStatus(await visibleProjectIds(actor)));
  });

  api.post("/retro/redo", async (c) => {
    const body = await c.req.json<{ projectId?: unknown; day?: unknown }>().catch(() => null);
    const projectId = typeof body?.projectId === "string" ? body.projectId : "";
    if (!isRetroDay(body?.day)) return c.json({ error: "day 必须是 YYYY-MM-DD" }, 400);
    const visible = await visibleProjectIds(actorOf(c));
    const exists = projectId && (await db.select({ id: projects.id, botId: projects.botId }).from(projects))
      .some((row) => row.id === projectId && !row.botId);
    if (!exists || (visible !== null && !visible.has(projectId))) return c.json({ error: "项目不存在" }, 404);
    await requestRetroRedo(projectId, body.day);
    return c.json(await retroStatus(visible));
  });
}
