// 整理档位给 React 用的那一面（单点在 lib/retroMode.ts）：读、写、跟着别处的切档追平。
//
// 别的窗口、别的入口切了档，服务端会推一条 retro.status；收到就重读一次设置（settingsSync 自己挡掉跨过写的
// 旧读），所以停在设置页的那个窗口也跟得上回顾页里点的暂停，不用离开再进来。
import { useCallback, useEffect, useState } from "react";
import type { AppSettings } from "@navi/shared";
import type { RetroMode } from "@navi/shared/retro";
import { api } from "../lib/api.ts";
import { useServerEvents } from "../lib/events.ts";
import { onRetroModeChange, retroMode } from "../lib/retroMode.ts";
import { useCatchUp, useCatchUpLink } from "../lib/useCatchUp.ts";

export function useRetroMode(): RetroMode | null {
  const [mode, setMode] = useState(retroMode);
  useEffect(() => {
    setMode(retroMode());
    return onRetroModeChange(() => setMode(retroMode()));
  }, []);
  const reread = useCallback(async () => {
    try {
      await api.settings();
      return true;
    } catch {
      return false;
    }
  }, []);
  const settings = useCatchUp(reread);
  const connected = useServerEvents((event) => {
    if (event.type === "retro.status") void settings.run();
  });
  useCatchUpLink(settings, connected);
  useEffect(() => { void settings.run(); }, [settings]);
  return mode;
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
