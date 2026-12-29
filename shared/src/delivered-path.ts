// 成品在文件接口里的地址：`.navi-delivered/<谁交的>.<哪一份>/<相对路径>`。成品交出来那一刻就定下它，以后只认
// 这一个（server/src/task-deliverables.ts）。写成路径的样子，查看器、网页预览和文档里的相对引用就照旧拼。

const DELIVERED = /^(\.navi-delivered\/([\w-]+)\.(\w+)\/)(.+)$/;

export const deliveredPath = (taskId: string, key: string, rest: string) => `.navi-delivered/${taskId}.${key}/${rest}`;

/** 不是成品的地址是 null。`base` = 前面那一段，带末尾的斜杠。 */
export function splitDelivered(path: string): { base: string; taskId: string; key: string; rest: string } | null {
  const match = DELIVERED.exec(path);
  return match && { base: match[1]!, taskId: match[2]!, key: match[3]!, rest: match[4]! };
}
