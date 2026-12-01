// 整理档位给 React 用的那一面（单点在 lib/retroMode.ts）：读、写、跟着别处的切档追平。
//
// 别的窗口、别的入口切了档，服务端会推一条 retro.status；收到就追平一次设置（settingsSync.refreshSettings：
// 撤回的读不写回、旧读不盖新读、跨写作废的等写落地再读，真被采用才算追平），所以停在设置页的那个窗口也跟得上
// 回顾页里点的暂停，不用离开再进来。追平失败时交出原因：眼下显示的是上次读到的那一档，得说一声。
import { useCallback, useEffect, useState } from "react";
import type { AppSettings } from "@navi/shared";
import type { RetroMode } from "@navi/shared/retro";
import { api } from "../lib/api.ts";
import { catchUpAbortKind } from "../lib/catchUp.ts";
import { useServerEvents } from "../lib/events.ts";
import { onRetroModeChange, retroMode } from "../lib/retroMode.ts";
import { refreshSettings } from "../lib/settingsSync.ts";
import { useCatchUp, useCatchUpLink } from "../lib/useCatchUp.ts";

/** mode：眼下该显示哪一档，还没读到过是 null；stale：最近一次追平没成的原因，成了是 null。 */
export function useRetroMode(): { mode: RetroMode | null; stale: string | null } {
  const [mode, setMode] = useState(retroMode);
  useEffect(() => {
    setMode(retroMode());
    return onRetroModeChange(() => setMode(retroMode()));
  }, []);
  const [stale, setStale] = useState<string | null>(null);
  const reread = useCallback(async (signal: AbortSignal) => {
    try {
      await refreshSettings(signal);
      setStale(null);
      return true;
    } catch (reason) {
      const kind = catchUpAbortKind(signal, reason);
      if (kind !== "stale") setStale(kind === "deadline" ? "读取超时" : reason instanceof Error && reason.message ? reason.message : "读取失败");
      return false;
    }
  }, []);
  const settings = useCatchUp(reread);
  const connected = useServerEvents((event) => {
    if (event.type === "retro.status") void settings.run();
  });
  useCatchUpLink(settings, connected);
  useEffect(() => { void settings.run(); }, [settings]);
  return { mode, stale };
}

/**
 * 切到这一档。跟「眼下显示的那一档」比（含还在排队的选择），一样就不再排一笔；不一样就排进 settingsSync 的
 * 同字段队列，最后点的那一下最后落地。存成了交回设置回执，没存上提示一声、交回 null。
 */
export async function chooseRetroMode(next: RetroMode, notify: (message: string) => void): Promise<AppSettings | null> {
  if (next === retroMode()) return null;
  try {
    return await api.patchSettings({ retroMode: next });
  } catch (error) {
    notify(error instanceof Error ? `整理档位没存上：${error.message}` : "整理档位没存上");
    return null;
  }
}
