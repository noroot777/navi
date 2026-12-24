// 「桌面应用」「关于与更新」两节共用：向壳要状态，壳不回话时说出来、给重试。
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "../components/ui.tsx";
import { inDesktopApp, watchDesktopApp, type DesktopAppState } from "../lib/desktopApp.ts";

export function useDesktopApp(): { app: DesktopAppState | null; fresh: boolean; notice: ReactNode } {
  const [app, setApp] = useState<DesktopAppState | null>(null);
  const [fresh, setFresh] = useState(false);
  const [silent, setSilent] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => watchDesktopApp((state, answered) => {
    setApp(state);
    setFresh(answered);
    if (answered) setSilent(false);
  }, () => setSilent(true)), [attempt]);

  // 浏览器里拿着 `?settings=desktop-app` 这样的链接进来：导航里没有这一节，这里说清为什么是空的。
  if (!inDesktopApp()) {
    return { app: null, fresh: false, notice: <div className="settings-empty">在 Navi 的 mac 或 Windows 应用里打开才有这一节。</div> };
  }
  return {
    app,
    fresh,
    notice: silent ? (
      <div className="settings-empty">
        <p>应用没有回应，拿不到这几项现在的状态。</p>
        <Button variant="secondary" onClick={() => { setSilent(false); setAttempt((n) => n + 1); }}>重试</Button>
      </div>
    ) : null,
  };
}
