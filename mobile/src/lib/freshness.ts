// 回来的应答能不能写进当前状态。两条规矩：
//   · **连接有代次**：换地址、换 key、换连法（直连 ↔ Hub）、经 Hub 换到另一台电脑，都开新的一代。上一代发出去的请求回来时一律作废，
//     不论成功、失败还是「你的 Navi 不在线」—— 不然上一台电脑的项目会盖在新连接上，旧 Hub 的 503 会点亮
//     新连接的横幅。
//   · **同一代里按发出的先后**：每类状态（列表数据、本机在不在线、名下有哪几台）只认比上次写进去的更晚发出的那一个。5 秒的
//     定时拉取、手动下拉、任务页的轮询会叠在一起，先发后到的旧结果不能盖掉更新的事实。
// 纯模块（不碰 store、不碰存储），scripts/test-hub-connection.mjs 直接跑它。

export interface RequestTicket {
  readonly epoch: number;
  readonly seq: number;
}

export type StateChannel = "list" | "hub" | "machines";

let epoch = 0;
let issued = 0;
const applied: Record<StateChannel, number> = { list: 0, hub: 0, machines: 0 };

/** 发请求那一刻领一张票。 */
export function issueTicket(): RequestTicket {
  issued += 1;
  return { epoch, seq: issued };
}

/** 这张票还属于当前这一代连接。 */
export const isCurrent = (ticket: RequestTicket): boolean => ticket.epoch === epoch;

/**
 * 拿这张票去写某一类状态：属于当前这一代、而且比上次写进去的发得更晚，才放行并记下；否则这次结果作废。
 * 同一张票可以写多类（一轮拉取同时写列表和「在线了」）。
 */
export function claim(channel: StateChannel, ticket: RequestTicket): boolean {
  if (ticket.epoch !== epoch || ticket.seq < applied[channel]) return false;
  applied[channel] = ticket.seq;
  return true;
}

/**
 * 一串操作要分几步走（先问、再删、再退回列表）时拿一个：之后每一步先问它，换过连接就停下，免得后半截落到另一台上。
 */
export function holdConnection(): () => boolean {
  const at = epoch;
  return () => at === epoch;
}

/** 名单里每一条各自是什么时候定下的：整份会拉，单条也会拉、会改，叠在一起时每一条都留最新的那一份。`gone` 是在这台手机上删掉的，编号不会再用。 */
const newLedger = () => ({ whole: 0, each: new Map<string, number>(), gone: new Set<string>() });
const ledgers = { projects: newLedger(), tasks: newLedger(), groups: newLedger() };
export type RowKind = keyof typeof ledgers;

/** 单独读到一条，写之前问一声：已经有更新的、手上正改着、或者删掉了，这次就作废。 */
export function claimRow(kind: RowKind, id: string, ticket: RequestTicket): boolean {
  const ledger = ledgers[kind];
  if (ticket.epoch !== epoch || ledger.gone.has(id) || ticket.seq <= Math.max(ledger.whole, ledger.each.get(id) ?? 0)) return false;
  ledger.each.set(id, ticket.seq);
  return true;
}

/** 手上开始改这一条了（rowWrites.ts）：改完之前，读到的都不收。 */
export const holdRow = (kind: RowKind, id: string): void => { ledgers[kind].each.set(id, Infinity); };

/** 就在这一刻定下的：改完了、刚建成的。之前发出去的读取看不到它，回来了也不收。 */
export const settleRow = (kind: RowKind, id: string): void => { ledgers[kind].each.set(id, issueTicket().seq); };

/** 删掉了：哪一趟读取、哪一个晚到的回执都带不回来。 */
export function buryRow(kind: RowKind, id: string): void {
  ledgers[kind].each.delete(id);
  ledgers[kind].gone.add(id);
}

export const isBuried = (kind: RowKind, id: string): boolean => ledgers[kind].gone.has(id);

/** 这张票读到的整份并进来：这之后单独定下的那几条听它们自己的，删掉的不回来。整份都过时了，手上的不动。 */
export function mergeRows<T extends { id: string }>(kind: RowKind, found: T[], held: T[], ticket: RequestTicket): T[] {
  const ledger = ledgers[kind];
  if (ticket.epoch !== epoch || ticket.seq <= ledger.whole) return held;
  ledger.whole = ticket.seq;
  for (const [id, at] of ledger.each) if (at <= ticket.seq) ledger.each.delete(id);
  const rows = ledger.gone.size ? found.filter((row) => !ledger.gone.has(row.id)) : found;
  if (!ledger.each.size) return rows;
  const newer = new Map(held.filter((row) => ledger.each.has(row.id)).map((row) => [row.id, row]));
  const known = new Set(rows.map((row) => row.id));
  return [
    ...[...newer.values()].filter((row) => !known.has(row.id)),
    ...rows.flatMap((row) => (ledger.each.has(row.id) ? newer.get(row.id) ?? [] : row)),
  ];
}

const caches = new Set<Map<unknown, unknown>>();

/** 跟着当前连接走的缓存：换了连接就清空。里面是那台电脑上的东西（装了哪些技能、能跑哪些模型），另一台不一样。 */
export function connectionCache<K, V>(): Map<K, V> {
  const cache = new Map<K, V>();
  caches.add(cache as Map<unknown, unknown>);
  return cache;
}

/** 换了一个连接：之前发出的票全部作废，跟着连接走的缓存清空。 */
export function nextEpoch(): void {
  epoch += 1;
  for (const cache of caches) cache.clear();
  applied.list = issued;
  applied.hub = issued;
  applied.machines = issued;
  for (const ledger of Object.values(ledgers)) {
    ledger.whole = issued;
    ledger.each.clear();
    ledger.gone.clear();
  }
}

/**
 * 上一代连接的应答回来了：调用点照失败处理即可，它说的已经不是眼前这一台。`delivered` = 那一台其实已经收下了
 * （2xx）；发消息的地方靠它判断草稿要不要留着，免得回去以后又发一遍。
 */
export class StaleConnectionError extends Error {
  readonly delivered: boolean;
  constructor(delivered = false) {
    super("连接已经换了，这次的结果作废");
    this.name = "StaleConnectionError";
    this.delivered = delivered;
  }
}
