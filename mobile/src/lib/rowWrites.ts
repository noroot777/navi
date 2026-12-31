// 在手机上改名单里的一条（分组改名、换并行串行、暂停、删掉……）。改动立刻画出来，请求一条接一条地发：
//   · 同一条的请求排队走，后一个等前一个有了回音才发，服务端收到的先后就是人点的先后。
//   · 画的 = 已经办成的那份 + 还没回音的每一步。回执里那份整行**不拿来用**：它说的是那一刻，后面可能又点了两下。
//   · 没办成只撤那一步，别的照旧。
//   · 改着的时候读到的不收；全有了回音再重拉一次，跟电脑对齐。
//   · 换了连接：排着没发的不发了（会落到另一台上），发出去的不管成没成都不再往眼前这台写。
// 不碰 store、不碰网络（由 rows.ts 接进来），scripts/test-row-writes.mjs 直接跑它。
import { buryRow, holdConnection, holdRow, settleRow, StaleConnectionError, type RowKind } from "./freshness.ts";

/** 这一步把那一行改成什么样；null = 删掉。 */
export type RowEdit<T> = (row: T) => T | null;

interface Line<T> {
  /** 已经办成的那份；手上没有这一条、或者删成了是 null。 */
  settled: T | null;
  waiting: { edit: RowEdit<T> }[];
  last: Promise<unknown>;
  here: () => boolean;
}

export interface RowWritesDeps<T> {
  find: (id: string) => T | undefined;
  /** 照这份画；null = 先不画它。 */
  show: (id: string, row: T | null) => void;
  /** 这一条手上的都有回音了。 */
  aligned: () => void;
}

export class RowWrites<T extends { id: string }> {
  private readonly lines = new Map<string, Line<T>>();
  private readonly kind: RowKind;
  private readonly deps: RowWritesDeps<T>;

  constructor(kind: RowKind, deps: RowWritesDeps<T>) {
    this.kind = kind;
    this.deps = deps;
  }

  /** 改一条。回的是这一步自己的回执，没办成就抛。 */
  async change<R>(id: string, edit: RowEdit<T>, work: () => Promise<R>): Promise<R> {
    const line = this.open(id);
    const step = { edit };
    line.waiting.push(step);
    this.paint(id, line);
    const mine = line.last.then(async () => {
      if (!line.here()) throw new StaleConnectionError();
      let done = false;
      try {
        const receipt = await work();
        done = true;
        return receipt;
      } finally {
        if (line.here()) this.close(id, line, step, done);
      }
    });
    line.last = mine.catch(() => {});
    return mine;
  }

  private open(id: string): Line<T> {
    const held = this.lines.get(id);
    if (held?.here()) return held;
    const line: Line<T> = { settled: this.deps.find(id) ?? null, waiting: [], last: Promise.resolve(), here: holdConnection() };
    this.lines.set(id, line);
    holdRow(this.kind, id);
    return line;
  }

  private close(id: string, line: Line<T>, step: { edit: RowEdit<T> }, done: boolean): void {
    const known = line.settled !== null;
    if (done && line.settled) line.settled = step.edit(line.settled);
    line.waiting = line.waiting.filter((one) => one !== step);
    this.paint(id, line);
    if (line.waiting.length) return;
    this.lines.delete(id);
    if (known && !line.settled) buryRow(this.kind, id);
    else settleRow(this.kind, id);
    this.deps.aligned();
  }

  private paint(id: string, line: Line<T>): void {
    this.deps.show(id, line.waiting.reduce<T | null>((row, step) => row && step.edit(row), line.settled));
  }
}
