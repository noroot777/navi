// 成品在文件接口里的地址：`.navi-delivered/<谁交的>.<哪一份>/<相对路径>`。成品交出来那一刻就定下它，以后只认
// 这一个（server/src/task-deliverables.ts）。写成路径的样子，查看器、网页预览和文档里的相对引用就照旧拼。

const DELIVERED = /^(\.navi-delivered\/([\w-]+)\.(\w+)\/)(.+)$/;

export const deliveredPath = (taskId: string, key: string, rest: string) => `.navi-delivered/${taskId}.${key}/${rest}`;

/** 另存下来的那一份分两层放，工作区里的和外面的不会撞到一起；navi 自己的记录在这两层之外。 */
export const SAVED_WORKSPACE = ".workspace";
export const SAVED_DISK = ".disk";

/** 地址里的相对路径给人看的样子：工作区里的是相对路径，外面的是绝对路径。 */
export const shownDelivered = (rest: string) => (rest.startsWith(`${SAVED_DISK}/`) ? rest.slice(SAVED_DISK.length)
  : rest.startsWith(`${SAVED_WORKSPACE}/`) ? rest.slice(SAVED_WORKSPACE.length + 1) : rest);

/** 不是成品的地址是 null。`base` = 前面那一段，带末尾的斜杠。 */
export function splitDelivered(path: string): { base: string; taskId: string; key: string; rest: string } | null {
  const match = DELIVERED.exec(path);
  return match && { base: match[1]!, taskId: match[2]!, key: match[3]!, rest: match[4]! };
}
