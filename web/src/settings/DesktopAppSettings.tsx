// 「设置 → 桌面应用」：mac app 的应用菜单、Windows app 的托盘菜单里那几项，在这里也能点。点的是壳里同一段
// 代码（lib/desktopApp.ts），确认框、重启服务这些照旧由壳弹原生的；这里只照壳推来的状态画。
import { useEffect, useState } from "react";
import { Button, Toggle } from "../components/ui.tsx";
import { desktopPlatform, inDesktopApp, sendDesktopApp, watchDesktopApp, type DesktopAppState } from "../lib/desktopApp.ts";

export function DesktopAppSettings() {
  const [app, setApp] = useState<DesktopAppState | null>(null);
  const [fresh, setFresh] = useState(false);
  const [silent, setSilent] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => watchDesktopApp((state, answered) => {
    setApp(state);
    setFresh(answered);
    if (answered) setSilent(false);
  }, () => setSilent(true)), [attempt]);
  const mac = desktopPlatform() === "mac";
  // 浏览器里拿着 `?settings=desktop-app` 的链接进来：导航里没有这一节，这里说清为什么是空的。
  if (!inDesktopApp()) return <div className="settings-empty">在 Navi 的 mac 或 Windows 应用里打开才有这一节。</div>;

  return (
    <>
      <header className="settings-heading">
        <div>
          <h1>桌面应用</h1>
          <p>{mac ? "和应用菜单「Navi」里的是同一份。" : "和托盘菜单里的是同一份。"}</p>
        </div>
      </header>
      {silent && (
        <div className="settings-empty">
          <p>应用没有回应，拿不到这几项现在的状态。</p>
          <Button variant="secondary" onClick={() => { setSilent(false); setAttempt((n) => n + 1); }}>重试</Button>
        </div>
      )}
      {app && (
        <section className="settings-section">
          <div className="settings-card">
            <div className="settings-row">
              <div>
                <b>Navi {app.version}</b>
              </div>
              {app.updates && (
                <Button variant="secondary" onClick={() => sendDesktopApp("checkUpdates")}>检查更新…</Button>
              )}
            </div>
            <div className="settings-row">
              <div>
                <b>登录时启动 Navi 服务</b>
                <small>登录电脑后服务就在后台跑着，不用先打开窗口。</small>
              </div>
              <Toggle
                name="登录时启动 Navi 服务"
                label={app.login.checked ? "已开启" : "已关闭"}
                checked={app.login.checked}
                disabled={!fresh || !app.login.enabled}
                onChange={() => sendDesktopApp("toggleLogin")}
              />
            </div>
            {app.local && (
              <div className="settings-row">
                <div>
                  <b>允许其他设备访问</b>
                  <small>
                    {app.remote.pending
                      ? "在跑的服务没按这个设置起，点一下按现在的设置重启服务。"
                      : "同一局域网或 Tailscale 里的设备连得进来，仍要在这台电脑上批准。切换会重启服务。"}
                  </small>
                </div>
                <Toggle
                  name="允许其他设备访问"
                  label={app.remote.pending ? "重启后生效" : app.remote.checked ? "已开启" : "已关闭"}
                  checked={app.remote.checked}
                  disabled={!fresh || !app.remote.enabled}
                  onChange={() => sendDesktopApp("toggleRemote")}
                />
              </div>
            )}
            {app.local && app.mcp && (
              <div className="settings-row">
                <div>
                  <b>Navi MCP 登记</b>
                  <small>看本机各家 CLI 有没有接上这台 Navi 的 MCP，没接上的可以当场补。</small>
                </div>
                <Button variant="secondary" onClick={() => sendDesktopApp("checkMcp")}>检查…</Button>
              </div>
            )}
            <div className="settings-row">
              <div>
                <b>应用日志</b>
                <small>服务起不来、窗口打不开时从这里找原因。</small>
              </div>
              <Button variant="secondary" onClick={() => sendDesktopApp("revealLogs")}>
                {mac ? "在访达中显示" : "打开文件夹"}
              </Button>
            </div>
          </div>
        </section>
      )}
    </>
  );
}
