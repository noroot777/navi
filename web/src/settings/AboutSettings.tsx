// 「设置 → 关于与更新」：装的是哪一版、查新版、把差最后一步的更新做完。点的和应用菜单 / 托盘菜单是壳里同一段代码
// （lib/desktopApp.ts）：查到新版问不问、换服务会打断谁，照旧由壳弹原生的窗口说。
import { NaviMark } from "../brand/NaviMark.tsx";
import { Button } from "../components/ui.tsx";
import { sendDesktopApp } from "../lib/desktopApp.ts";
import { useDesktopApp } from "./useDesktopApp.tsx";

export function AboutSettings() {
  const { app, fresh, notice } = useDesktopApp();
  return (
    <>
      {notice}
      {app && (
        <>
          <header className="settings-about">
            <span className="settings-about-mark navi-tile"><NaviMark size={36} /></span>
            <div>
              <h1>Navi</h1>
              <p>{app.version}</p>
            </div>
            {app.updates ? (
              <Button variant="secondary" disabled={!fresh || app.checking} onClick={() => sendDesktopApp("checkUpdates")}>
                {app.checking ? "正在检查…" : "检查更新…"}
              </Button>
            ) : <small>开发构建，不自动更新</small>}
          </header>
          {(app.pendingUpdate || app.dataDir || app.service) && (
            <section className="settings-section">
              <div className="settings-card">
                {app.pendingUpdate && (
                  <div className="settings-row">
                    <b>更新还差最后一步</b>
                    <Button disabled={!fresh} onClick={() => sendDesktopApp("resumeUpdate")}>{app.pendingUpdate}</Button>
                  </div>
                )}
                {app.dataDir && <div className="settings-row"><b>数据</b><span>{app.dataDir}</span></div>}
                {app.service && <div className="settings-row"><b>服务</b><span>{app.service}</span></div>}
              </div>
            </section>
          )}
        </>
      )}
    </>
  );
}
