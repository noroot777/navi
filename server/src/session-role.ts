import type { SessionRole } from "@navi/shared";

export const NON_EXECUTOR_ROLES: string[] = ["reviewer", "advisor", "discussion"] satisfies SessionRole[];

export function isExecutorSession(row: { role: string }): boolean {
  return !NON_EXECUTOR_ROLES.includes(row.role);
}
