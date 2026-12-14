import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { AGENT_TYPES } from "@navi/shared";
import type { ChatMember } from "@navi/shared/chat";
import { db } from "../db/index.js";
import { agents, chatRooms, projects, tasks } from "../db/schema.js";
import { actorOf, isHumanPrincipal } from "../auth/context.js";
import { canSeeProject } from "../auth/visibility.js";
import { canUseOwned, filterOwned } from "../auth/owned.js";
import { id } from "../util.js";
import type { RoomRow } from "./service.js";
import { NAVI_HEADERS, requestHeader } from "../request-headers.js";

/** 这场侧聊此刻归不归他看：侧聊是他建的、主任务还在原来的项目里、他还看得见那个项目。 */
export async function visibleRoom(c: Context): Promise<RoomRow | undefined> {
  const actor = actorOf(c);
  if (!isHumanPrincipal(actor)) return;
  const row = (await db.select().from(chatRooms).where(eq(chatRooms.id, c.req.param("roomId")!))).at(0);
  if (!row) return;
  const parent = (await db.select().from(tasks).where(eq(tasks.id, row.parentTaskId))).at(0);
  if (!parent || parent.projectId !== row.projectId) return;
  if (await canUseOwned(row, actor) && await visibleProject(c, row.projectId)) return row;
}

export async function visibleProject(c: Context, projectId: string) {
  return await canSeeProject(actorOf(c), projectId) && (await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId))).length > 0;
}

export function isHumanRequest(c: Context) {
  return isHumanPrincipal(actorOf(c)) && !requestHeader(c, NAVI_HEADERS.sourceTaskId) && !requestHeader(c, NAVI_HEADERS.turnToken);
}

/** 成员 + 执行器的组合键。用 JSON 拼，免得分隔符和 id / 类型里的字符撞上。 */
const executorKey = (memberId: string, agentType: unknown, executorId: string) => JSON.stringify([memberId, agentType, executorId]);

/**
 * 校验一份成员配置（侧聊只有一位：答它的智能体）。`existing` 是这场侧聊当前已经存下来的那位：**已经存在的那一条
 * 不再重新体检执行器**——profile 被删之后，页面原样回传这份陈旧配置也不该被 400 掉。新填进来的执行器仍然照常校验，
 * 运行时也仍有 `invokeChat` 那道闸（执行器没了会明说「请在侧聊里重新选择」），所以放行存量不会让活跑到别人的
 * profile 上。
 */
export async function parseMembers(value: unknown, c: Context, existing: ChatMember[] = []): Promise<ChatMember[]> {
  if (!Array.isArray(value) || !value.length || value.length > 24) throw new Error("请选择 1–24 位成员。");
  const profiles = await filterOwned(await db.select().from(agents), actorOf(c));
  const grandfathered = new Set(existing.flatMap((member) => member.executorId ? [executorKey(member.id, member.agentType, member.executorId)] : []));
  const names = new Set<string>();
  const ids = new Set<string>();
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") throw new Error("成员配置无效。");
    const raw = entry as Record<string, unknown>;
    if (typeof raw.name !== "string" || !/^[\p{L}\p{N}_·.-]{1,32}$/u.test(raw.name) || names.has(raw.name)) throw new Error("成员名须唯一，限 32 字，不含空格或 @。");
    if (!AGENT_TYPES.includes(raw.agentType as ChatMember["agentType"])) throw new Error("请选择有效的智能体。");
    const executorId = typeof raw.executorId === "string" && raw.executorId ? raw.executorId : null;
    const memberId = typeof raw.id === "string" && /^[\w-]{1,80}$/u.test(raw.id) ? raw.id : id();
    if (executorId && !profiles.some((profile) => profile.id === executorId && profile.type === raw.agentType)
      && !grandfathered.has(executorKey(memberId, raw.agentType, executorId))) throw new Error("所选执行器不存在或类型不匹配。");
    for (const field of ["model", "reasoningEffort"] as const) {
      if (raw[field] != null && (typeof raw[field] !== "string" || raw[field].length > 200)) throw new Error("模型或智能水平无效。");
    }
    if (ids.has(memberId)) throw new Error("成员编号重复。");
    names.add(raw.name);
    ids.add(memberId);
    return { id: memberId, name: raw.name, agentType: raw.agentType as ChatMember["agentType"], executorId, model: raw.model as string || null, reasoningEffort: raw.reasoningEffort as string || null };
  });
}

