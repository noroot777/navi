// 整理档位给 React 用的那一面（单点在 retroModeStore.ts）。
//
// read = true 时自己读整理状态来追档位：设置页用，进页面读一次，别的窗口、别的入口切了档（服务端推 retro.status）
// 再读；读失败交出原因，眼下显示的是上次读到的那一档，得说一声。回顾页不用自己读：useRetroData 本来就跟着
// retro.status 读整理状态，读到的都交给 store，没刷新上也由它说。
import { useCallback, useEffect, useState } from "react";
import type { RetroMode } from "@navi/shared/retro";
import { catchUpAbortKind } from "../lib/catchUp.ts";
import { useServerEvents } from "../lib/events.ts";
import { useCatchUp, useCatchUpLink } from "../lib/useCatchUp.ts";
import { retroApi } from "./retroApi.ts";
import { noteRetroStatus, onRetroModeChange, shownRetroMode } from "./retroModeStore.ts";

/** mode：眼下该显示哪一档，还没读到过是 null；stale：最近一次读档位没成的原因，成了（或不读）是 null。 */
export function useRetroMode({ read }: { read: boolean }): { mode: RetroMode | null; stale: string | null } {
  const [mode, setMode] = useState(shownRetroMode);
  useEffect(() => {
    setMode(shownRetroMode());
    return onRetroModeChange(() => setMode(shownRetroMode()));
  }, []);
  const [stale, setStale] = useState<string | null>(null);
  const reread = useCallback(async (signal: AbortSignal) => {
    try {
      noteRetroStatus(await retroApi.status(signal));
      setStale(null);
      return true;
    } catch (reason) {
      const kind = catchUpAbortKind(signal, reason);
      if (kind !== "stale") setStale(kind === "deadline" ? "读取超时" : reason instanceof Error && reason.message ? reason.message : "读取失败");
      return false;
    }
  }, []);
  const status = useCatchUp(reread);
  const connected = useServerEvents((event) => {
    if (event.type === "retro.status") void status.run();
  }, read);
  useCatchUpLink(status, connected);
  useEffect(() => { if (read) void status.run(); }, [status, read]);
  return { mode, stale: read ? stale : null };
}
