// 五段 cron（分 时 日 月 周），按本机时区。支持 *、n、a-b、*/n、a-b/n 和逗号列表；不支持秒和英文名。
// 任务的「到点重跑」（server/src/schedules.ts）和 Bot 的定时（server/src/bot/schedules.ts）认的是同一份。
const FIELDS = [
  { name: "分", min: 0, max: 59 },
  { name: "时", min: 0, max: 23 },
  { name: "日", min: 1, max: 31 },
  { name: "月", min: 1, max: 12 },
  { name: "周", min: 0, max: 6 },
] as const;

function fieldMatches(field: string, value: number, min: number, max: number): boolean {
  return field.split(",").some((part) => {
    let step = 1;
    let range = part;
    const slash = part.indexOf("/");
    if (slash !== -1) {
      step = Number(part.slice(slash + 1)) || 1;
      range = part.slice(0, slash);
    }
    let lo = min;
    let hi = max;
    if (range !== "*") {
      const dash = range.indexOf("-");
      if (dash !== -1) {
        lo = Number(range.slice(0, dash));
        hi = Number(range.slice(dash + 1));
      } else {
        lo = hi = Number(range);
      }
    }
    if (value < lo || value > hi) return false;
    return (value - lo) % step === 0;
  });
}

export function cronMatches(expr: string, d: Date): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [mi, ho, dom, mo, dow] = parts;
  return (
    fieldMatches(mi, d.getMinutes(), 0, 59) &&
    fieldMatches(ho, d.getHours(), 0, 23) &&
    fieldMatches(dom, d.getDate(), 1, 31) &&
    fieldMatches(mo, d.getMonth() + 1, 1, 12) &&
    fieldMatches(dow, d.getDay(), 0, 6)
  );
}

/** 写法不对给一句说明，对了给 null。匹配器对写错的段会悄悄当成「永远不中」，所以存之前先过这一道。 */
export function cronError(expr: string): string | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return "要写五段：分 时 日 月 周（例如 0 9 * * 1-5）";
  for (const [index, field] of parts.entries()) {
    const { name, min, max } = FIELDS[index]!;
    for (const part of field.split(",")) {
      const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
      if (!match) return `「${name}」这一段写法不认得：${part}`;
      const [, , lo, hi, step] = match;
      const numbers = [lo, hi].filter((value): value is string => value !== undefined).map(Number);
      if (numbers.some((value) => value < min || value > max)) return `「${name}」要在 ${min}–${max} 之间：${part}`;
      if (numbers.length === 2 && numbers[0]! > numbers[1]!) return `「${name}」的范围前大后小：${part}`;
      if (step !== undefined && Number(step) < 1) return `「${name}」的步长至少是 1：${part}`;
    }
  }
  return null;
}

/** `from` 之后（不含 `from` 所在那一分钟）第一次命中的整分；一年内都不中给 null（比如 2 月 30 日）。 */
export function nextCronRun(expr: string, from: Date): Date | null {
  if (cronError(expr)) return null;
  const [mi, ho, dom, mo, dow] = expr.trim().split(/\s+/) as [string, string, string, string, string];
  const start = new Date(from);
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  // 按天跳、天里按时跳、时里按分跳：最坏一年 366 × 24 × 60 次判断，平常几步就到。
  const day = new Date(start);
  day.setHours(0, 0, 0, 0);
  for (let i = 0; i <= 366; i++, day.setDate(day.getDate() + 1)) {
    if (!fieldMatches(dom, day.getDate(), 1, 31) || !fieldMatches(mo, day.getMonth() + 1, 1, 12) || !fieldMatches(dow, day.getDay(), 0, 6)) continue;
    for (let hour = 0; hour < 24; hour++) {
      if (!fieldMatches(ho, hour, 0, 23)) continue;
      for (let minute = 0; minute < 60; minute++) {
        if (!fieldMatches(mi, minute, 0, 59)) continue;
        const at = new Date(day);
        at.setHours(hour, minute, 0, 0);
        if (at >= start) return at;
      }
    }
  }
  return null;
}

/**
 * 相邻两次之间最短隔几分钟（看时、分两段；跨零点那一段也算，按连着两天都跑的最坏情形）。一天只命中一次给 1440，
 * 一次都不中给 Infinity。日、月、周只决定哪天跑，不会让两次挨得更近。
 */
export function cronMinGapMinutes(expr: string): number {
  if (cronError(expr)) return Infinity;
  const [mi, ho] = expr.trim().split(/\s+/) as [string, string];
  const hits: number[] = [];
  for (let hour = 0; hour < 24; hour++) {
    if (!fieldMatches(ho, hour, 0, 23)) continue;
    for (let minute = 0; minute < 60; minute++) if (fieldMatches(mi, minute, 0, 59)) hits.push(hour * 60 + minute);
  }
  if (!hits.length) return Infinity;
  let gap = hits[0]! + 1440 - hits.at(-1)!;
  for (let i = 1; i < hits.length; i++) gap = Math.min(gap, hits[i]! - hits[i - 1]!);
  return gap;
}
