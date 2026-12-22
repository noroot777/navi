// 项目成员与项目邀请(项目层)。§六。只有 work 装配挂(routes.ts):Hub 上没有项目,这些活在各人本机上。
import type { Hono } from "hono";
import { and, eq, isNull } from "drizzle-orm";
import type { ProjectInviteInfo, ProjectRole } from "@navi/shared";
import { db } from "../db/index.js";
import { projectInvites, projects } from "../db/schema.js";
import { id, now } from "../util.js";
import { actorOf, authErrorResponse, isAccountHolder } from "./context.js";
import { getUser, mintToken, tokenDigest } from "./store.js";
import {
  addProjectMember,
  explicitProjectAdminCount,
  isExplicitProjectMember,
  listProjectMembers,
  removeProjectMember,
  requireProjectAccess,
  requireProjectAdmin,
} from "./visibility.js";

/** 路由体内统一的 403/401 落地。 */
function mapAuthError(error: unknown): { status: 401 | 403; body: { error: string } } {
  const mapped = authErrorResponse(error);
  if (mapped) return mapped;
  throw error;
}

// ── 项目成员(§六)──────────────────────────────────────────────────────────

/**
 * 「这个人能不能被写进这个项目的成员表」——直加(POST)与改角色(PATCH)**同一份判据**。
 *
 * 两条端点各写各的检查是本仓库吃过的亏(`docs/incidents.md`「对称端点只改了一个」):
 * PATCH 曾经只查调用者是不是项目管理员就直接 `addProjectMember`,而那是个 **upsert** ——
 * 于是它既能把一个**根本不存在的 userId** 写成项目管理员(成员列表显示「(已删除)」,
 * 还占着 `explicitProjectAdminCount` 的名额,把真管理员降级/移除的保护顶掉),也能把
 * POST 明确拒掉的**停用账号**写进去(第 2 轮审查 P2)。
 *
 * `mode: "patch"` 多一条:目标必须已经是**显式**成员。不在名单里就指回直加入口 ——
 * 「改角色」这条路不该同时是第二个加人入口。
 */
async function memberTargetRefusal(
  projectId: string,
  userId: string,
  mode: "add" | "patch",
): Promise<{ status: 404 | 409; body: { error: string } } | null> {
  const user = await getUser(userId);
  // 「只能邀请实例中已存在的用户」(§六)——不在系统里就明确指路,不静默建号。
  if (!user) return { status: 404, body: { error: "这个人不在实例里。找管理员给他开通账号后再邀请" } };
  if (user.status === "suspended") return { status: 409, body: { error: "这个账号已被停用" } };
  if (mode === "add" || (await isExplicitProjectMember(projectId, userId))) return null;
  return {
    status: 404,
    body: {
      error: user.role === "admin"
        ? "实例管理员在每个项目里都是隐式管理员，这一行不能改角色（名单里标着「实例管理员」）"
        : "这个人还不是这个项目的成员，先用「添加成员」把他加进来",
    },
  };
}

export function mountProjectMemberRoutes(api: Hono): void {
  api.get("/projects/:id/members", async (c) => {
    const projectId = c.req.param("id");
    try {
      await requireProjectAccess(actorOf(c), projectId);
    } catch (error) {
      const mapped = mapAuthError(error);
      return c.json(mapped.body, mapped.status);
    }
    return c.json(await listProjectMembers(projectId));
  });

  // 选人直加:从实例名单里挑,立即加入,无「接受」步骤(§六)。
  api.post("/projects/:id/members", async (c) => {
    const projectId = c.req.param("id");
    const actor = actorOf(c);
    try {
      await requireProjectAdmin(actor, projectId);
    } catch (error) {
      const mapped = mapAuthError(error);
      return c.json(mapped.body, mapped.status);
    }
    const b = await c.req.json<{ userId?: string; role?: string }>().catch(() => ({} as Record<string, never>));
    const userId = (b.userId ?? "").trim();
    if (!userId) return c.json({ error: "userId required" }, 400);
    const refusal = await memberTargetRefusal(projectId, userId, "add");
    if (refusal) return c.json(refusal.body, refusal.status);
    const role: ProjectRole = b.role === "admin" ? "admin" : "member";
    await addProjectMember({ projectId, userId, role, addedBy: actor.userId });
    return c.json(await listProjectMembers(projectId), 201);
  });

  api.patch("/projects/:id/members/:userId", async (c) => {
    const projectId = c.req.param("id");
    const userId = c.req.param("userId");
    try {
      await requireProjectAdmin(actorOf(c), projectId);
    } catch (error) {
      const mapped = mapAuthError(error);
      return c.json(mapped.body, mapped.status);
    }
    // 改角色底下是 upsert,所以它跟直加走同一份判据(见 memberTargetRefusal)。
    const refusal = await memberTargetRefusal(projectId, userId, "patch");
    if (refusal) return c.json(refusal.body, refusal.status);
    const b = await c.req.json<{ role?: string }>().catch(() => ({} as Record<string, never>));
    const role: ProjectRole = b.role === "admin" ? "admin" : "member";
    if (role === "member" && (await explicitProjectAdminCount(projectId, userId)) === 0) {
      return c.json({ error: "这是项目里最后一个管理员，不能降级" }, 409);
    }
    await addProjectMember({ projectId, userId, role, addedBy: actorOf(c).userId });
    return c.json(await listProjectMembers(projectId));
  });

  // 移除成员;成员也可以自行退出(userId === 自己时只要求可见性)。
  api.delete("/projects/:id/members/:userId", async (c) => {
    const projectId = c.req.param("id");
    const userId = c.req.param("userId");
    const actor = actorOf(c);
    // 「自行退出」同样只认真人:否则源任务项目里跑着的 agent 能把 owner 本人退出去
    // (它对源任务项目恰好有可见性,这条分支只查可见性)。agent 落到项目管理员那条。
    const leaving = isAccountHolder(actor) && actor.userId === userId;
    try {
      if (leaving) await requireProjectAccess(actor, projectId);
      else await requireProjectAdmin(actor, projectId);
    } catch (error) {
      const mapped = mapAuthError(error);
      return c.json(mapped.body, mapped.status);
    }
    if ((await explicitProjectAdminCount(projectId, userId)) === 0) {
      return c.json({ error: "这是项目里最后一个管理员，先指定另一个管理员再退出" }, 409);
    }
    await removeProjectMember(projectId, userId);
    return c.json({ removed: true });
  });

  // ── 项目邀请链接 ──────────────────────────────────────────────────────────
  // 一条链接发群里,多个**已有账号**的人点开即加入。只能发普通成员角色(§六)。
  api.get("/projects/:id/invite", async (c) => {
    const projectId = c.req.param("id");
    try {
      await requireProjectAdmin(actorOf(c), projectId);
    } catch (error) {
      const mapped = mapAuthError(error);
      return c.json(mapped.body, mapped.status);
    }
    const rows = (await db.select().from(projectInvites).where(eq(projectInvites.projectId, projectId)))
      .filter((r) => !r.revokedAt && (!r.expiresAt || Date.parse(r.expiresAt) > Date.now()));
    // token 只在创建那一刻回一次;这里只报「有没有一条活着的」。
    return c.json({ active: rows.length > 0, expiresAt: rows.at(0)?.expiresAt ?? null });
  });

  api.post("/projects/:id/invite", async (c) => {
    const projectId = c.req.param("id");
    const actor = actorOf(c);
    try {
      await requireProjectAdmin(actor, projectId);
    } catch (error) {
      const mapped = mapAuthError(error);
      return c.json(mapped.body, mapped.status);
    }
    const b = await c.req.json<{ days?: number }>().catch(() => ({} as Record<string, never>));
    // 作废旧的:一个项目同时只有一条活链接,免得作废了一条另一条还在群里飘。
    await db
      .update(projectInvites)
      .set({ revokedAt: now() })
      .where(and(eq(projectInvites.projectId, projectId), isNull(projectInvites.revokedAt)));
    const token = mintToken();
    const days = typeof b.days === "number" && b.days > 0 && b.days <= 365 ? Math.round(b.days) : null;
    await db.insert(projectInvites).values({
      id: id(),
      projectId,
      tokenHash: tokenDigest(token),
      createdBy: actor.userId,
      createdAt: now(),
      expiresAt: days ? new Date(Date.now() + days * 86_400_000).toISOString() : null,
      revokedAt: null,
    });
    return c.json({ inviteUrl: `/join/${token}` }, 201);
  });

  api.delete("/projects/:id/invite", async (c) => {
    const projectId = c.req.param("id");
    try {
      await requireProjectAdmin(actorOf(c), projectId);
    } catch (error) {
      const mapped = mapAuthError(error);
      return c.json(mapped.body, mapped.status);
    }
    await db
      .update(projectInvites)
      .set({ revokedAt: now() })
      .where(and(eq(projectInvites.projectId, projectId), isNull(projectInvites.revokedAt)));
    return c.json({ revoked: true });
  });

  // 说明页(未登录也能看)——它只泄露项目名,不泄露内容。
  api.get("/auth/project-invite/:token", async (c) => {
    const row = (
      await db.select().from(projectInvites).where(eq(projectInvites.tokenHash, tokenDigest(c.req.param("token"))))
    ).at(0);
    if (!row) return c.json({ error: "这条邀请链接不存在" }, 404);
    const project = (await db.select().from(projects).where(eq(projects.id, row.projectId))).at(0);
    if (!project) return c.json({ error: "这条邀请对应的项目已经不在了" }, 404);
    const invalid = row.revokedAt
      ? "这条邀请链接已被作废"
      : row.expiresAt && Date.parse(row.expiresAt) <= Date.now()
        ? "这条邀请链接已过期"
        : undefined;
    const info: ProjectInviteInfo = {
      projectId: project.id,
      projectName: project.name,
      role: "member",
      expiresAt: row.expiresAt,
      ...(invalid ? { invalid } : {}),
    };
    return c.json(info);
  });

  // 点「加入」。**必须已登录**(链接只能发给已有账号的人,§六);没登录时前端先引导输 key。
  api.post("/auth/project-invite/:token", async (c) => {
    const actor = actorOf(c);
    if (actor.kind !== "user" || !actor.userId) {
      return c.json({ error: "先用你的 key 登录，再点加入。没有账号请找这台机器的管理员开通", needsAuth: true }, 401);
    }
    const row = (
      await db.select().from(projectInvites).where(eq(projectInvites.tokenHash, tokenDigest(c.req.param("token"))))
    ).at(0);
    if (!row) return c.json({ error: "这条邀请链接不存在" }, 404);
    if (row.revokedAt) return c.json({ error: "这条邀请链接已被作废" }, 409);
    if (row.expiresAt && Date.parse(row.expiresAt) <= Date.now()) {
      return c.json({ error: "这条邀请链接已过期" }, 409);
    }
    await addProjectMember({ projectId: row.projectId, userId: actor.userId, role: "member", addedBy: row.createdBy });
    return c.json({ projectId: row.projectId });
  });
}

/** 删项目时把它的邀请链接一起清掉。 */
export async function deleteProjectInvites(projectId: string): Promise<void> {
  await db.delete(projectInvites).where(eq(projectInvites.projectId, projectId));
}
