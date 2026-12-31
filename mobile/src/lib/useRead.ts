import { useCallback, useState } from "react";
import { ReadSlot, type ReadState } from "./readSlot";

/**
 * 界面上反复读的一份东西，谁作数归 readSlot.ts 管。`read` 要稳定（useCallback），它一变 `load` 就跟着变。
 * `load` 不抛错，成没成看 `error`；要当场说的用它回的那个错（不作数的失败不回）。
 */
export function useRead<T>(read: () => Promise<T>): ReadState<T> & {
  load: () => Promise<unknown>;
  change: (next: (held: T | undefined) => T | undefined) => void;
} {
  const [slot] = useState(() => new ReadSlot<T>());
  const [state, setState] = useState(slot.state);
  const load = useCallback(async (): Promise<unknown> => {
    const turn = slot.begin();
    setState(slot.state);
    let failed: unknown = null;
    try {
      slot.land(turn, await read());
    } catch (error) {
      if (slot.fail(turn, error)) failed = error;
    }
    setState(slot.state);
    return failed;
  }, [slot, read]);
  const change = useCallback((next: (held: T | undefined) => T | undefined) => {
    slot.change(next);
    setState(slot.state);
  }, [slot]);
  return { ...state, load, change };
}
