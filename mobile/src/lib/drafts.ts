// 还没发出去的字：任务里的回复、问题的答复、新建任务的正文。
//
//   · 每份草稿挂在「写给哪一台电脑」名下（`draftScope`）：换到另一台时它留在原处，换回来还在，也不会出现在另一台的
//     输入框里。
//   · 每写一次是新的一版。发出去的是哪一版，成功后只扔那一版（`holdDraft`）：应答可能很晚才到，这期间人可能已经
//     切走又切回来、改成了别的，那些字还没发过。
//
// 只在内存里，关掉 app 就没了。纯模块，scripts/test-hub-machines.mjs 直接跑它。
interface Draft { value: unknown; version: number }

const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
/** 归属后来才说清的：旧的名下 → 现在的名下。 */
const moved = new Map<string, string>();
let version = 0;

/** 写给哪一台：连的地址，经 Hub 时再加上是哪一台电脑。 */
export const draftScope = (baseURL: string | null, machineId: string | null): string => `${baseURL ?? ""}|${machineId ?? ""}`;

export const draftKey = (scope: string, kind: string, id: string): string => [scope, kind, id].join("\n");

const resolve = (key: string): string => {
  const cut = key.indexOf("\n");
  const to = moved.get(key.slice(0, cut));
  return to === undefined ? key : to + key.slice(cut);
};

const changed = () => { for (const listener of [...listeners]) listener(); };

export const readDraft = <T,>(key: string): T | undefined => drafts.get(resolve(key))?.value as T | undefined;

/** `undefined` 和空串 = 没有草稿。 */
export function writeDraft(key: string, value: unknown): void {
  version += 1;
  if (value === undefined || value === "") drafts.delete(resolve(key));
  else drafts.set(resolve(key), { value, version });
  changed();
}

/** 发出之前拿一个；发成了再调它，只扔发出去的那一版，之后又改过的留着。 */
export function holdDraft(key: string): () => void {
  const sent = drafts.get(resolve(key))?.version;
  return () => {
    if (sent === undefined || drafts.get(resolve(key))?.version !== sent) return;
    drafts.delete(resolve(key));
    changed();
  };
}

/** `from` 名下的其实就是 `to` 这一台：写过的挪过去，还开着的页面接着写也落到那边。 */
export function moveDrafts(from: string, to: string): void {
  if (from === to) return;
  for (const [key, draft] of [...drafts]) {
    if (!key.startsWith(`${from}\n`)) continue;
    drafts.delete(key);
    drafts.set(to + key.slice(from.length), draft);
  }
  moved.set(from, to);
  changed();
}

export function subscribeDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
