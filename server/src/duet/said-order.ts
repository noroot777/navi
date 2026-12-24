// 人说的话在讨论记录里排在哪儿。
//
// 记录只往末尾追加（record.ts 按字节认一场从哪儿开始，中间插一行就错位了），而那句话要等讨论者确认收下才写：回执迟到、补写晚了，
// 它起的那一轮可能已经答完落盘。照追加的先后读就成了先答后问，所以读的时候一律排好再用，网页实时那一路同一条规则（duetState.ts）。
interface Said { type?: unknown; speaker?: unknown; round?: unknown }

/** 人的话排到它起的那一轮的发言前面。重新开场后轮次从 1 重来，只在最后那一场里找。 */
export function inOrder<T extends Said>(rows: readonly T[]): T[] {
  const ordered: T[] = [];
  for (const row of rows) {
    let at = ordered.length;
    if (!row.type && row.speaker === "user" && typeof row.round === "number") {
      for (let index = ordered.length - 1; index >= 0; index -= 1) {
        const { type, speaker, round } = ordered[index]!;
        if (type || typeof round !== "number") continue; // 开门、起跑这些不是发言
        if (round < row.round) break;
        if (round === row.round && speaker !== "user") at = index;
      }
    }
    ordered.splice(at, 0, row);
  }
  return ordered;
}
