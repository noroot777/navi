/** 滑动窗口计数，只在内存里：重启后从头数。 */
export class RateWindow {
  private readonly hits = new Map<string, number[]>();
  private swept = Date.now();
  constructor(private readonly limit: { max: number; windowMs: number }) {}

  /** 还在限额里就占一次。 */
  take(key: string): boolean {
    this.sweep();
    const recent = this.recent(key);
    const ok = recent.length < this.limit.max;
    if (ok) recent.push(Date.now());
    if (recent.length) this.hits.set(key, recent);
    return ok;
  }

  /** 满了的话，多少秒以后才有位子。 */
  retryAfter(key: string): number {
    const recent = this.recent(key);
    return recent.length < this.limit.max ? 0 : Math.max(1, Math.ceil((recent[0]! + this.limit.windowMs - Date.now()) / 1000));
  }

  private recent(key: string): number[] {
    const since = Date.now() - this.limit.windowMs;
    return (this.hits.get(key) ?? []).filter((at) => at > since);
  }

  /** 不再来的那些不留着。一个窗口扫一遍就够，不必每次都把所有人看一遍。 */
  private sweep(): void {
    const now = Date.now();
    if (now - this.swept < this.limit.windowMs) return;
    this.swept = now;
    for (const [key, times] of this.hits) if (times.at(-1)! <= now - this.limit.windowMs) this.hits.delete(key);
  }
}

/** 同一句话十分钟只说一次的运行日志。 */
export function quietLog(prefix: string): (reason: string) => void {
  const said = new RateWindow({ max: 1, windowMs: 10 * 60_000 });
  return (reason) => { if (said.take(reason)) console.warn(`[navi] ${prefix}：${reason}`); };
}
