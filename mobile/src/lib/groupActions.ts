import type { Group, Task } from "@navi/shared";

/** 整组能做什么：有没开跑的才给「运行」，有在跑、在排的才给「暂停」。没事可做的按钮不摆出来。 */
export function groupActions(group: Pick<Group, "paused">, members: readonly Pick<Task, "status">[]): { canRun: boolean; canPause: boolean } {
  const some = (...statuses: Task["status"][]) => members.some((task) => statuses.includes(task.status));
  return {
    canRun: !!group.paused || some("backlog", "paused"),
    canPause: !group.paused && some("running", "queued"),
  };
}
