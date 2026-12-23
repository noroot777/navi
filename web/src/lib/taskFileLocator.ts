// 「正文里提到的这条路径是不是工作区里真有的文件」的缓存与重查——React 和 HTTP 都不在这里，
// 由 taskFileLocate.ts 接上（这样才能拿假时钟把「过期之后有没有真的重查」钉死）。
//
// 核心不变量：**还挂在屏幕上的路径，答案过期了就重查**，不是只给缓存记一个过期时间。
// agent 常常先说「我要写 docs/plan.md」、过一会儿才真写出来；第一次问的答案是「没有」，
// 而那一处正文一直挂着、不会重挂——只在挂载那一刻问一次，它就永远点不了（审查第 1 轮 F1）。
// 所以每条答案带一个到期时刻，有人在看的那些由一个定时巡检在到期后重新排进下一批。
//
//   • 「有」五分钟复核一次（文件可能被删了）；
//   • 「没有」先 20 秒、再按次数翻倍，封顶两分钟：长会话里那几十处 `fileView.openFile`
//     一类永远不会存在，不该每 20 秒整批再问一遍；
//   • 替别的路径找上级目录时顺带问的（`watchUnder`），连着几次「没有」就不再自动重查，
//     见 PATIENCE；
//   • 请求失败（断网、服务端重启）不改答案，只把下次重查排在 20 秒后——一次抖动不该把已经
//     点得开的链接变回普通文字；
//   • 缓存满了只清没人在看的那些。

/** `local` = 工作区外、本机打得开的路径（`path` 是绝对路径），点了交给本机程序（`/api/open-local`）。 */
export type TaskFileTarget = { path: string; kind: "file" | "dir"; local?: true };
export type LocateEntries = Record<string, TaskFileTarget | null>;

export type Known = {
  value: TaskFileTarget | null;
  /** 过了这一刻，有人在看就重查。 */
  expires: number;
  /** 连着答「没有」的次数，决定下一次隔多久再问。 */
  misses: number;
};

export const HIT_TTL = 5 * 60_000;
export const MISS_TTL = 20_000;
export const MISS_TTL_MAX = 2 * 60_000;
export const SWEEP_MS = 5_000;
const BATCH_WINDOW = 30;
/** 跟服务端 `MAX_LOCATE_PATHS` 同一个数：多了就拆成几批。 */
const BATCH_SIZE = 200;
const MAX_KNOWN = 5000;
/**
 * 挂着的路径连着答几次「没有」之后不再自动重查。正文自己写着的那条（`shown`）一直查；它附近的词
 * 是不是目录（`dir`）问一次就够——`useState` 不会变成目录，写成路径的目录自己就有一处 `shown`；
 * 拼出来的（`nested`）多等一会儿，文件可能刚要写出来。之后哪条正文再提到同一条路径，会重新问。
 */
const PATIENCE = { shown: Number.POSITIVE_INFINITY, nested: 4, dir: 1 };
type Interest = keyof typeof PATIENCE;

type Timers = {
  setTimeout: (callback: () => void, ms: number) => number;
  clearTimeout: (handle: number) => void;
};

export function createTaskFileLocator({ locate, now = Date.now, timers, visible = () => true }: {
  locate: (taskId: string, paths: string[]) => Promise<LocateEntries>;
  now?: () => number;
  timers: Timers;
  /** 页面藏在后台时不巡检：没人看的答案过期了也不急着重查。 */
  visible?: () => boolean;
}) {
  const known = new Map<string, Known>();
  const queued = new Map<string, Set<string>>();
  const inflight = new Map<string, Promise<void>>();
  /** 此刻有几处正文挂着这条路径、各为了什么（key → 次数 + 拆开的 taskId/path）。 */
  const watched = new Map<string, { taskId: string; path: string; counts: Record<Interest, number> }>();
  const listeners = new Set<() => void>();
  let flushTimer = 0;
  let sweepTimer = 0;

  const keyOf = (taskId: string, path: string) => `${taskId}\u0000${path}`;
  const fresh = (entry: Known | undefined) => !!entry && now() < entry.expires;
  const emit = () => { for (const listener of listeners) listener(); };

  function evictUnwatched() {
    for (const key of known.keys()) if (!watched.has(key)) known.delete(key);
  }

  function settle(taskId: string, paths: readonly string[], entries: LocateEntries | null) {
    if (known.size > MAX_KNOWN) evictUnwatched();
    const at = now();
    for (const path of paths) {
      const key = keyOf(taskId, path);
      const previous = known.get(key);
      inflight.delete(key);
      if (!entries) {
        known.set(key, { value: previous?.value ?? null, expires: at + MISS_TTL, misses: previous?.misses ?? 0 });
        continue;
      }
      const value = entries[path] ?? null;
      const misses = value ? 0 : (previous && !previous.value ? previous.misses : 0) + 1;
      const ttl = value ? HIT_TTL : Math.min(MISS_TTL * 2 ** (misses - 1), MISS_TTL_MAX);
      known.set(key, { value, expires: at + ttl, misses });
    }
    emit();
  }

  function flush() {
    if (flushTimer) timers.clearTimeout(flushTimer);
    flushTimer = 0;
    for (const [taskId, paths] of queued) {
      const list = [...paths];
      for (let at = 0; at < list.length; at += BATCH_SIZE) {
        const chunk = list.slice(at, at + BATCH_SIZE);
        const done = locate(taskId, chunk)
          .then((entries) => settle(taskId, chunk, entries), () => settle(taskId, chunk, null));
        for (const path of chunk) inflight.set(keyOf(taskId, path), done);
      }
    }
    queued.clear();
  }

  function want(taskId: string, path: string) {
    const key = keyOf(taskId, path);
    if (fresh(known.get(key)) || inflight.has(key)) return;
    const paths = queued.get(taskId) ?? new Set<string>();
    paths.add(path);
    queued.set(taskId, paths);
    if (!flushTimer) flushTimer = timers.setTimeout(flush, BATCH_WINDOW);
  }

  function recheck() {
    for (const [key, { taskId, path, counts }] of watched) {
      const interest = counts.shown ? "shown" : counts.nested ? "nested" : "dir";
      if ((known.get(key)?.misses ?? 0) < PATIENCE[interest]) want(taskId, path);
    }
  }

  /** 把有人在看、又已经过期的那些排进下一批。 */
  function sweep() {
    sweepTimer = 0;
    if (!watched.size) return;
    if (visible()) recheck();
    sweepTimer = timers.setTimeout(sweep, SWEEP_MS);
  }

  const peek = (taskId: string, path: string) => known.get(keyOf(taskId, path));

  /** 一处正文挂上这条路径：马上问（没答案或过期时），之后过期了自动重查，直到它卸下来。 */
  function watch(taskId: string, path: string, interest: Interest) {
    const key = keyOf(taskId, path);
    const entry = watched.get(key) ?? { taskId, path, counts: { shown: 0, nested: 0, dir: 0 } };
    entry.counts[interest] += 1;
    watched.set(key, entry);
    want(taskId, path);
    if (!sweepTimer) sweepTimer = timers.setTimeout(sweep, SWEEP_MS);
    return () => {
      entry.counts[interest] -= 1;
      if (!entry.counts.shown && !entry.counts.nested && !entry.counts.dir) watched.delete(key);
    };
  }

  /** `path` 接在 `dirs` 里真是目录的那几个后面。遇到还没问到的就停：更近的没定，不往远处找。 */
  function under(taskId: string, path: string, dirs: readonly string[]) {
    const paths = new Set<string>();
    for (const dir of dirs) {
      const entry = peek(taskId, dir);
      if (!entry) return { paths, settled: false };
      if (entry.value?.kind === "dir") paths.add(`${entry.value.path.replace(/[\\/]+$/, "")}/${path}`);
    }
    return { paths, settled: true };
  }

  return {
    peek,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    watch: (taskId: string, path: string) => watch(taskId, path, "shown"),
    /** `path` 在 `dirs`（近的在前）哪个目录下找得到；`null` = 都没有，`undefined` = 还没问全。 */
    peekUnder(taskId: string, path: string, dirs: readonly string[]): TaskFileTarget | null | undefined {
      const { paths, settled } = under(taskId, path, dirs);
      for (const candidate of paths) {
        const entry = peek(taskId, candidate);
        if (!entry) return undefined;
        if (entry.value) return entry.value;
      }
      return settled ? null : undefined;
    },
    /**
     * 分两步问：先问 `dirs` 哪些真是目录，答案到了再问 `path` 在不在它们下面。正文还在往外流时
     * `dirs` 一直在长，用 `update` 换：只挂新来的、放掉不再需要的（目录没了，拼在它下面的也跟着放）。
     */
    watchUnder(taskId: string, path: string) {
      let dirs: readonly string[] = [];
      const holding = { dir: new Map<string, () => void>(), nested: new Map<string, () => void>() };
      const hold = (interest: "dir" | "nested", wanted: ReadonlySet<string>) => {
        const held = holding[interest];
        for (const target of wanted) if (!held.has(target)) held.set(target, watch(taskId, target, interest));
        for (const [target, release] of held) {
          if (wanted.has(target)) continue;
          held.delete(target);
          release();
        }
      };
      const follow = () => hold("nested", under(taskId, path, dirs).paths);
      listeners.add(follow);
      return {
        update(next: readonly string[]) {
          dirs = next;
          hold("dir", new Set(dirs));
          follow();
        },
        release() {
          listeners.delete(follow);
          hold("dir", new Set());
          hold("nested", new Set());
        },
      };
    },
    /** 页面从后台切回来：不等下一次巡检。 */
    revisit: () => { if (visible()) recheck(); },
    /** 点下去的那一刻还没问到时用：不等攒批，马上问。 */
    async locateNow(taskId: string, path: string): Promise<TaskFileTarget | null> {
      const key = keyOf(taskId, path);
      const entry = known.get(key);
      if (fresh(entry)) return entry!.value;
      want(taskId, path);
      if (queued.size) flush();
      await inflight.get(key);
      return known.get(key)?.value ?? null;
    },
  };
}
