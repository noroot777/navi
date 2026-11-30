// 工作回顾自己的时钟：调度（空闲多久、退避到几点、读不出来的隔多久再读）和记账时刻用同一个，
// 两边按同一把尺子比。线上就是真时钟；测试拨它（worker.ts 的 configureRetro）。
let clock: () => number = () => Date.now();

export const retroNowMs = (): number => clock();
export const retroNowIso = (): string => new Date(clock()).toISOString();

export function setRetroClock(next: () => number): void {
  clock = next;
}
