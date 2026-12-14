// Bot 能看见哪些项目（docs/bots.md §7「可见项目」、§8「以主人的权限为上限」）。
//
// 判据三层取交集：全部普通项目（隐藏项目一律不算）∩ 主人看得见的（多人模式按主人的成员表，主人是实例管理员
// 就不设限，停用 / 删掉了就什么都没有）∩ Bot 自己勾的（null = 全部，之后新建的也算）。
// Bot 自己那个隐藏项目另算：它的对话就在里面，回合凭证得看得见自己。
//
// 这里只算集合，不判「这次请求是谁」—— 那是 auth/visibility.ts 的事；它 import 这里，这里不回头 import 它。
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { projectMembers, projects, users } from "../db/schema.js";
import { isMultiUser } from "../auth/mode.js";
import type { BotRow } from "./registry.js";

/** Bot 看得见的普通项目（不含它自己的隐藏项目）。 */
export async function botVisibleProjectIds(bot: Pick<BotRow, "ownerUserId" | "visibleProjectIds">): Promise<Set<string>> {
  const ordinary = (await db.select({ id: projects.id, botId: projects.botId }).from(projects))
    .filter((row) => !row.botId).map((row) => row.id);
  const owners = await ownerProjectIds(bot.ownerUserId);
  const chosen = bot.visibleProjectIds ? new Set(bot.visibleProjectIds) : null;
  return new Set(ordinary.filter((id) => (owners === null || owners.has(id)) && (chosen === null || chosen.has(id))));
}

/** Bot 回合凭证的可见集：看得见的普通项目 + 它自己的隐藏项目。 */
export async function botAgentScope(bot: BotRow): Promise<Set<string>> {
  const scope = await botVisibleProjectIds(bot);
  scope.add(bot.projectId);
  return scope;
}

/** 主人看得见的项目。null = 不设限（自用模式 / 主人是实例管理员）。 */
async function ownerProjectIds(ownerUserId: string | null): Promise<Set<string> | null> {
  if (!(await isMultiUser())) return null;
  const owner = ownerUserId ? (await db.select().from(users).where(eq(users.id, ownerUserId))).at(0) : undefined;
  if (!owner || owner.status === "suspended") return new Set();
  if (owner.role === "admin") return null;
  const rows = await db.select({ projectId: projectMembers.projectId }).from(projectMembers)
    .where(eq(projectMembers.userId, owner.id));
  return new Set(rows.map((row) => row.projectId));
}
