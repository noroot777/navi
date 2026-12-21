// 用户管理(实例层,仅管理员)。§五。项目成员与项目邀请(项目层)在 project-member-routes.ts。
import type { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import type { UserRole } from "@navi/shared";
import { dirNameFromNameHint, suggestDirName, suggestGitEmail, userDirNameError } from "@navi/shared/multiuser";
import { db } from "../db/index.js";
import { schedules, tasks } from "../db/schema.js";
import { stopTask } from "../runs.js";
import { setTaskStatus } from "../status.js";
import { actorOf, authErrorResponse, isAccountHolder, isAdminActor, requireAdmin } from "./context.js";
import { ensureUserHomeDir, isMultiUser } from "./mode.js";
import {
  loginableAdminCount,
  createUser,
  dirNameTaken,
  getUser,
  issueInvite,
  listUsers,
  nameTaken,
  pendingInviteUserIds,
  resumeUser,
  revokeInvitesOf,
  suspendUser,
  toUserView,
  updateUser,
} from "./store.js";
import { initUserCliEnv } from "./user-cli.js";

/** 路由体内统一的 403/401 落地。 */
function mapAuthError(error: unknown): { status: 401 | 403; body: { error: string } } {
  const mapped = authErrorResponse(error);
  if (mapped) return mapped;
  throw error;
}

export function mountUserRoutes(api: Hono): void {
  // ── 用户名单 ───────────────────────────────────────────────────────────────
  // **全员可见**(§四):项目管理员邀人时要选人。但只有管理员看得到状态/目录名这些
  // 管理字段,普通用户拿到的是精简版。
  api.get("/users", async (c) => {
    if (!(await isMultiUser())) return c.json([]);
    const actor = actorOf(c);
    const rows = await listUsers();
    if (!isAdminActor(actor)) {
      return c.json(
        rows
          .filter((u) => u.status !== "suspended")
          .map((u) => ({ id: u.id, name: u.name, role: u.role })),
      );
    }
    const pending = await pendingInviteUserIds();
    return c.json(rows.map((u) => toUserView(u, pending.has(u.id))));
  });

  api.post("/users", async (c) => {
    try {
      requireAdmin(actorOf(c));
    } catch (error) {
      const mapped = mapAuthError(error);
      return c.json(mapped.body, mapped.status);
    }
    if (!(await isMultiUser())) return c.json({ error: "自用模式没有用户概念" }, 400);
    const b = await c.req.json<{
      name?: string;
      role?: string;
      dirName?: string;
      gitName?: string;
      gitEmail?: string;
    }>().catch(() => ({} as Record<string, never>));

    const name = (b.name ?? "").trim();
    if (!name) return c.json({ error: "姓名必填" }, 400);
    if (await nameTaken(name)) return c.json({ error: `已经有一个叫「${name}」的用户了` }, 409);
    const dirName = (b.dirName ?? "").trim() || suggestDirName(name);
    // 没传 dirName、姓名又推不出一个(中文名必然如此)时,别回一句干巴巴的「目录名必填」——
    // 那对着一张已经填了姓名的表单是句谜语。
    if (!dirName) return c.json({ error: dirNameFromNameHint(name) }, 400);
    const dirError = userDirNameError(dirName);
    if (dirError) return c.json({ error: `目录名不合法：${dirError}` }, 400);
    if (await dirNameTaken(dirName)) return c.json({ error: `目录名「${dirName}」已被占用` }, 409);
    const role: UserRole = b.role === "admin" ? "admin" : "member";

    // 目录与个人 CLI 环境在**建用户时**就位(§五/§九):等到第一次派任务再建的话,
    // 那一刻的失败会表现成一个莫名其妙的执行错误。
    //
    // **目录排在落库之前**。反过来的话(第 1 轮审查 P1),目录建不出来时库里已经留下
    // 一个没有邀请链接、也没有 key 的用户,而它把姓名和目录名双双占死 —— 管理员照原样
    // 重试会撞 409「已经有一个叫「X」的用户了」,只能先去删那个残行。先建目录则失败时
    // 库里一个字都没动,把路径腾开重试即可。
    try {
      await ensureUserHomeDir(dirName);
    } catch (error) {
      const status = ((error as { status?: number }).status ?? 500) as 500;
      return c.json({ error: `目录没建出来，用户也没建：${(error as Error).message}` }, status);
    }
    const user = await createUser({
      name,
      role,
      dirName,
      gitName: (b.gitName ?? "").trim() || name,
      gitEmail: (b.gitEmail ?? "").trim() || suggestGitEmail(name, dirName),
      createdBy: actorOf(c).userId,
    });
    await initUserCliEnv(user.id);
    const token = await issueInvite(user.id, actorOf(c).userId);
    return c.json({ user: toUserView(user, true), inviteUrl: `/claim/${token}` }, 201);
  });

  // 改姓名 / 角色 / git 署名。**目录名不在可改之列**(§七 设定后锁死)。
  api.patch("/users/:id", async (c) => {
    const actor = actorOf(c);
    const target = c.req.param("id");
    const user = await getUser(target);
    if (!user) return c.json({ error: "用户不存在" }, 404);
    // 「本人」只认真人登录态:回合凭证的 userId 是任务 owner 的,但它不是那个人
    // (isAccountHolder 的注释)。不加这一句的话,agent 走的就是下面这条自改分支 ——
    // 实测能改掉 owner 的 git 署名(第 2 轮审查 P1)。它落到 requireAdmin 上被挡住:
    // agent 恒 member,永远过不了。
    const self = isAccountHolder(actor) && actor.userId === target;
    // 本人可以改自己的姓名与 git 署名;角色只有管理员能动。
    if (!self) {
      try {
        requireAdmin(actor);
      } catch (error) {
        const mapped = mapAuthError(error);
        return c.json(mapped.body, mapped.status);
      }
    }
    const b = await c.req.json<{ name?: string; role?: string; gitName?: string; gitEmail?: string; dirName?: string }>()
      .catch(() => ({} as Record<string, never>));
    if (b.dirName !== undefined && b.dirName !== user.dirName) {
      return c.json({ error: "目录名设定后锁死：一改，所有已建项目的路径都会失效。确要改请走文档化的手工迁移步骤" }, 409);
    }
    const patch: Record<string, unknown> = {};
    if (b.name !== undefined) {
      const name = b.name.trim();
      if (!name) return c.json({ error: "姓名不能为空" }, 400);
      if (await nameTaken(name, target)) return c.json({ error: `已经有一个叫「${name}」的用户了` }, 409);
      patch.name = name;
    }
    if (b.gitName !== undefined) patch.gitName = b.gitName.trim();
    if (b.gitEmail !== undefined) patch.gitEmail = b.gitEmail.trim();
    if (b.role !== undefined) {
      if (!isAdminActor(actor)) return c.json({ error: "只有实例管理员可以改角色" }, 403);
      const role: UserRole = b.role === "admin" ? "admin" : "member";
      // 「最后一个管理员」按**登录得进来**算,不是按「没被停用」算:名单里那个刚建出来、
      // key 还没领的管理员顶不上这个位置(store.ts `canSignIn`)。
      if (role === "member" && user.role === "admin" && (await loginableAdminCount(target)) === 0) {
        return c.json({
          error: "这是最后一个能登录进来的管理员，不能降级（降了就没人能管用户和实例设置了）。还没领 key 或已停用的管理员顶不上这个位置",
        }, 409);
      }
      patch.role = role;
    }
    if (Object.keys(patch).length) await updateUser(target, patch);
    const updated = await getUser(target);
    return c.json(toUserView(updated!));
  });

  // ── 停用 / 恢复 ───────────────────────────────────────────────────────────
  // 停用 = 断会话 + 停他名下 running/queued 任务 + 暂停他建的日程(§五 B7)。
  // **不做删除** —— 那牵扯归属转移。
  api.post("/users/:id/suspend", async (c) => {
    try {
      requireAdmin(actorOf(c));
    } catch (error) {
      const mapped = mapAuthError(error);
      return c.json(mapped.body, mapped.status);
    }
    const target = c.req.param("id");
    const user = await getUser(target);
    if (!user) return c.json({ error: "用户不存在" }, 404);
    if (target === actorOf(c).userId) return c.json({ error: "不能停用自己" }, 409);
    if (user.role === "admin" && (await loginableAdminCount(target)) === 0) {
      return c.json({
        error: "这是最后一个能登录进来的管理员，不能停用。还没领 key 或已停用的管理员顶不上这个位置",
      }, 409);
    }

    await suspendUser(target);
    await revokeInvitesOf(target);

    // 停任务走**现有 stop 语义**:先真杀进程,杀不到再落状态。只改数据库不停进程是
    // 已知事故模式(`docs/incidents.md`「只改数据库不停进程」)。
    const live = (await db.select().from(tasks).where(eq(tasks.ownerUserId, target)))
      .filter((t) => t.status === "running" || t.status === "queued");
    const stopped: string[] = [];
    for (const task of live) {
      try {
        if (!stopTask(task.id)) await setTaskStatus(task.id, "canceled");
        stopped.push(task.id);
      } catch (e) {
        console.warn(`[navi] 停用 ${target} 时停不掉任务 ${task.id}:`, e);
      }
    }
    // 日程:暂停而不是删除。恢复启用后由本人自行续跑(§五)。
    const activeSchedules = await db
      .select({ id: schedules.id })
      .from(schedules)
      .where(and(eq(schedules.ownerUserId, target), eq(schedules.enabled, true)));
    if (activeSchedules.length) {
      await db
        .update(schedules)
        .set({ enabled: false })
        .where(and(eq(schedules.ownerUserId, target), eq(schedules.enabled, true)));
    }
    return c.json({ ok: true, stoppedTasks: stopped, pausedSchedules: activeSchedules.length });
  });

  // 恢复只恢复「能不能登录」。任务与日程**不自动续跑** —— 由本人自己决定(§五)。
  api.post("/users/:id/resume", async (c) => {
    try {
      requireAdmin(actorOf(c));
    } catch (error) {
      const mapped = mapAuthError(error);
      return c.json(mapped.body, mapped.status);
    }
    const user = await getUser(c.req.param("id"));
    if (!user) return c.json({ error: "用户不存在" }, 404);
    await resumeUser(user.id);
    // 还没领过 key 的人恢复后需要一条新链接才能进来。
    const inviteUrl = user.keyHash ? null : `/claim/${await issueInvite(user.id, actorOf(c).userId)}`;
    return c.json({ ok: true, inviteUrl });
  });

  // 重发/作废专属邀请链接。**只对还没领到 key 的账号**开(见 `issueInvite` 顶部)。
  api.post("/users/:id/invite", async (c) => {
    try {
      requireAdmin(actorOf(c));
    } catch (error) {
      const mapped = mapAuthError(error);
      return c.json(mapped.body, mapped.status);
    }
    const user = await getUser(c.req.param("id"));
    if (!user) return c.json({ error: "用户不存在" }, 404);
    // 已经领到 key 的人不在这条路上:这条链接是**匿名**领取入口,给一个还在用的账号
    // 开它,等于开一条延迟生效的接管入口(旧 key 先继续有效,谁拿到链接谁稍后接管),
    // 而且正好绕开「本人不能从管理员入口重置自己的 key」(第 5 轮审查 P1)。换 key 有
    // 两条明确的路:别人走「重置 key」(旧 key 即刻失效),本人走 `/auth/rotate-key`。
    if (user.keyHash) {
      return c.json({
        error: "这个人已经领到 key 了。要给他换一把请用「重置 key」——你自己那把在「我的账号 → 重新生成 key」里换",
      }, 409);
    }
    const token = await issueInvite(user.id, actorOf(c).userId);
    return c.json({ inviteUrl: `/claim/${token}` });
  });

  api.delete("/users/:id/invite", async (c) => {
    try {
      requireAdmin(actorOf(c));
    } catch (error) {
      const mapped = mapAuthError(error);
      return c.json(mapped.body, mapped.status);
    }
    await revokeInvitesOf(c.req.param("id"));
    return c.json({ revoked: true });
  });

}
