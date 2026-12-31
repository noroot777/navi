// 「这个任务在等我指挥吗」的判据。纯逻辑放在 lib：列表的年龄闸（lib/taskTree）和行内
// 写的字（lib/statusLine）读的必须是同一份 —— **标出来的和留下来的必须是
// 同一批**，各写一份迟早会一边标着「等你答复」一边把它折进「显示另外 N 条」。
// 判据本体是 shared/src/task-attention.ts 的 needsYourCommand（web 与 server 的飞书推送
// 同读那一份）；这里只多一层 mobile 的展示口径：归档任务不再等任何人，一律不标。
import type { TaskListItem } from "@navi/shared";
import { isTeamLead, needsYourCommand as stuckOnYou } from "@navi/shared/task-attention";
import { workersOf } from "@navi/shared/team";

/** 一批任务里有几个验证没过 —— 团队那一行要在折叠状态下替执行者说。 */
export function verifyFailedCount(tasks: TaskListItem[]): number {
  return tasks.filter((task) => !task.archived && !task.question && task.stage === "verify_failed").length;
}

/**
 * 「停在这儿等你指挥」。团队要**连执行者一起看**：调度台派完活自己落回 idle，问题和
 * 「验证未通过」都写在执行者身上，只读调度台那一行会把整队判成没事发生 —— 而列表上
 * 团队卡确实替执行者喊了话（列表里那行「等你答复」「N 人验证没过」），标了就不能藏。
 *
 * 不收 paused：停在检查点是等续跑指令，行内没有跟提问同级的醒目标识，硬拉进豁免就成了
 * 「留下来的比标出来的多」，同样违反上面那条原则。web 端同此。
 */
export function needsYourCommand(task: TaskListItem, allTasks: TaskListItem[]): boolean {
  const own = (item: TaskListItem) => !item.archived && stuckOnYou(item);
  if (own(task)) return true;
  return isTeamLead(task) && workersOf(allTasks, task.id).some(own);
}
