import { useCallback, useState, useSyncExternalStore } from "react";
import { getBaseURL } from "./config";
import { draftKey, draftScope, holdDraft, readDraft, subscribeDrafts, writeDraft } from "./drafts";
import { useStore } from "./store";

export type DraftUpdate<T> = T | undefined | ((current: T | undefined) => T | undefined);

/**
 * 一份草稿（drafts.ts）：现在的内容、改它、以及发出之前拿的「发成了就扔这一版」。写给哪一台在页面打开那一刻就定下
 * 了：发送途中换了电脑，没发成的字也还是回到原来那台名下。
 */
export function useDraft<T>(kind: string, id: string): [T | undefined, (next: DraftUpdate<T>) => void, () => () => void] {
  const [scope] = useState(() => draftScope(getBaseURL(), useStore.getState().machine?.id ?? null));
  const key = draftKey(scope, kind, id);
  const read = () => readDraft<T>(key);
  const value = useSyncExternalStore(subscribeDrafts, read, read);
  const write = useCallback((next: DraftUpdate<T>) => {
    writeDraft(key, typeof next === "function" ? (next as (current: T | undefined) => T | undefined)(readDraft<T>(key)) : next);
  }, [key]);
  const hold = useCallback(() => holdDraft(key), [key]);
  return [value, write, hold];
}
