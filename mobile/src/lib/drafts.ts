// 还没发出去的字：任务里的回复、问题的答复、新建任务的正文。
//
// 每份草稿挂在「写给哪一台电脑」名下（`draftScope`）：换到另一台时它留在原处，换回来还在，也不会出现在另一台的
// 输入框里。只在内存里，关掉 app 就没了。纯模块，scripts/test-hub-machines.mjs 直接跑它。
const drafts = new Map<string, unknown>();
const listeners = new Set<() => void>();

/** 写给哪一台：连的地址，经 Hub 时再加上是哪一台电脑。 */
export const draftScope = (baseURL: string | null, machineId: string | null): string => `${baseURL ?? ""}|${machineId ?? ""}`;

export const draftKey = (scope: string, kind: string, id: string): string => [scope, kind, id].join("\n");

export const readDraft = <T,>(key: string): T | undefined => drafts.get(key) as T | undefined;

/** `undefined` 和空串 = 没有草稿。 */
export function writeDraft(key: string, value: unknown): void {
  if (value === undefined || value === "") drafts.delete(key);
  else drafts.set(key, value);
  for (const listener of [...listeners]) listener();
}

export function subscribeDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
