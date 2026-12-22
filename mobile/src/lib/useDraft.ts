import { useCallback, useState, useSyncExternalStore } from "react";
import { getBaseURL } from "./config";
import { draftKey, draftScope, readDraft, subscribeDrafts, writeDraft } from "./drafts";
import { useStore } from "./store";

/**
 * 一份草稿（drafts.ts）。写给哪一台在页面打开那一刻就定下了：发送途中换了电脑，没发成的字也还是回到原来那台名下。
 */
export function useDraft<T>(kind: string, id: string): [T | undefined, (next: T | undefined | ((current: T | undefined) => T | undefined)) => void] {
  const [scope] = useState(() => draftScope(getBaseURL(), useStore.getState().machine?.id ?? null));
  const key = draftKey(scope, kind, id);
  const read = () => readDraft<T>(key);
  const value = useSyncExternalStore(subscribeDrafts, read, read);
  const write = useCallback((next: T | undefined | ((current: T | undefined) => T | undefined)) => {
    writeDraft(key, typeof next === "function" ? (next as (current: T | undefined) => T | undefined)(readDraft<T>(key)) : next);
  }, [key]);
  return [value, write];
}
