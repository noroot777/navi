// 经 Hub 打开的几台电脑同在一个网址下，localStorage 是同一份；同一个标签页换看另一台，sessionStorage 也还在。
// 草稿、展开状态、上次选的项目这些都是按任务、按项目记的，两台的编号对不上还好，对上了就是把一台的东西摆到
// 另一台上（接力过去的任务编号就是同一个）。所以页面属于哪一台，键就落在哪一台名下：
//   `navi:x` → `navi@<编号>:x`，`navi.x` → `navi@<编号>.x`
//
// 垫在 Storage 的原型上，各处照旧读写 `navi:x`，新写的键自动隔离；只有 SHARED_KEYS 里点了名的几项两台共用。
// 没有编号（直接开在本机上）时整个不垫。由 storageRenameBoot.ts 在任何模块读存储之前装上。
const SEPARATORS = [":", "."] as const;

/** 只关乎「我怎么看」、一个字都不提任务和项目的那几项；加上配对票据，它是 Hub 账号的事，跟哪台电脑无关。 */
export const SHARED_KEYS: ReadonlySet<string> = new Set([
  "navi.colorTheme", // index.html 的内联脚本直接读它
  "navi.sidebarLayout",
  "navi.typography",
  "navi:sidebar-width",
  "navi:sidebar-collapsed",
  "navi:diff-layout",
  "navi:file-list-layout",
  "navi:terminal-appearance",
  "navi:terminal-height",
  "navi:system-notify",
  "navi:pair-ticket",
]);

const isOurs = (key: string): boolean => SEPARATORS.some((mark) => key.startsWith(`navi${mark}`));

/** 代码里写的键 → 存储里实际的键。 */
export function physicalKey(key: string, machine: string): string {
  return isOurs(key) && !SHARED_KEYS.has(key) ? `navi@${machine}${key.slice("navi".length)}` : key;
}

/** 存储里实际的键 → 代码里写的键。另一台的、没说是哪台的返回 null：对这个页面来说它们不存在。 */
export function logicalKey(key: string, machine: string): string | null {
  const own = `navi@${machine}`;
  if (key.startsWith(own) && SEPARATORS.some((mark) => key[own.length] === mark)) return `navi${key.slice(own.length)}`;
  if (key.startsWith("navi@") || (isOurs(key) && !SHARED_KEYS.has(key))) return null;
  return key;
}

type StoragePrototype = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key">;

export function isolateStorage(machine: string, proto: StoragePrototype = Storage.prototype): void {
  const { getItem, setItem, removeItem, key } = proto;
  proto.getItem = function (this: Storage, name: string) { return getItem.call(this, physicalKey(String(name), machine)); };
  proto.setItem = function (this: Storage, name: string, value: string) { setItem.call(this, physicalKey(String(name), machine), value); };
  proto.removeItem = function (this: Storage, name: string) { removeItem.call(this, physicalKey(String(name), machine)); };
  // 枚举：不属于这台的位置给 null，跟「枚举途中被别的标签页删掉」是同一种样子，枚举的地方本来就要认。
  proto.key = function (this: Storage, index: number) {
    const name = key.call(this, index);
    return name === null ? null : logicalKey(name, machine);
  };
}

/**
 * 别的标签页写存储时的 `storage` 事件带的是实际的键：改回代码里写的那个再往下传，另一台的直接拦住。
 * 必须是 window 上第一个 `storage` 监听 —— 同一个目标上的监听按登记先后跑。
 */
export function isolateStorageEvents(machine: string, target: Pick<Window, "addEventListener"> = window): void {
  target.addEventListener("storage", (event) => {
    if (event.key === null) return;
    const name = logicalKey(event.key, machine);
    if (name === null) event.stopImmediatePropagation();
    else if (name !== event.key) Object.defineProperty(event, "key", { value: name });
  }, { capture: true });
}
