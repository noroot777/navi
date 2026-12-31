// 从电脑上反复读来的一份东西（会话、待发送、审查……）现在是什么。读取会叠在一起：定时的、下拉的、回到前台补的，
// 先发的可能后到。所以谁作数看**发出的先后**，不看到达的先后：
//   · 读成了：比手上这份发得晚才收，早发晚到的丢掉。
//   · 没读成：手上那份留着，只记下为什么。之后发的已经读成了，这次失败就不提。
//   · 手上刚办成一件事（撤回一条、多排一条）：之前发出去的读取都看不到它，回来了也不收。
// 换了连接由 api 的出口拦（freshness.ts），换了任务由页面整个重挂。纯模块，scripts/test-read-slot.mjs 直接跑它。
export interface ReadState<T> {
  /** 还没读成过是 undefined。 */
  value: T | undefined;
  error: unknown;
  /** 有结果了没有，成败都算。 */
  tried: boolean;
  /** 最近发出去的那一趟还没回来。 */
  busy: boolean;
}

export class ReadSlot<T> {
  state: ReadState<T> = { value: undefined, error: null, tried: false, busy: false };
  private issued = 0;
  private valueAt = 0;
  private errorAt = 0;

  /** 要去读了；回来时拿这个号交结果。 */
  begin(): number {
    this.issued += 1;
    this.state = { ...this.state, busy: true };
    return this.issued;
  }

  land(turn: number, value: T): void {
    this.arrive(turn);
    if (turn <= this.valueAt) return;
    this.valueAt = turn;
    this.state = { ...this.state, value, tried: true, error: turn > this.errorAt ? null : this.state.error };
  }

  /** 答的是这次失败作不作数：之后发的已经有结果了，就不提它。 */
  fail(turn: number, error: unknown): boolean {
    this.arrive(turn);
    if (turn <= this.valueAt || turn <= this.errorAt) return false;
    this.errorAt = turn;
    this.state = { ...this.state, error, tried: true };
    return true;
  }

  change(next: (held: T | undefined) => T | undefined): void {
    this.valueAt = this.issued;
    this.errorAt = this.issued;
    this.state = { ...this.state, value: next(this.state.value), busy: false };
  }

  private arrive(turn: number): void {
    if (turn === this.issued && this.state.busy) this.state = { ...this.state, busy: false };
  }
}
