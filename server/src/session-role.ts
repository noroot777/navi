import type { SessionRole } from "@navi/shared";
import { and, eq, notInArray } from "drizzle-orm";
import { sessions } from "./db/schema-sessions.js";

export const NON_EXECUTOR_ROLES: string[] = ["reviewer", "advisor", "discussion"] satisfies SessionRole[];

export function isExecutorSession(row: { role: string }): boolean {
  return !NON_EXECUTOR_ROLES.includes(row.role);
}

export function executorSessionsOf(taskId: string) {
  return and(eq(sessions.taskId, taskId), notInArray(sessions.role, NON_EXECUTOR_ROLES));
}
