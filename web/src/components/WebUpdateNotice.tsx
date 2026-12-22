import { useEffect, useSyncExternalStore } from "react";
import { subscribeConnection } from "../lib/events.ts";
import { probeWebBuild, subscribeWebBuild, webBuildOutdated } from "../lib/webBuild.ts";

/** 本机换了一份前端、这个页面还是旧的（lib/webBuild.ts）：一直挂着，直到用户刷新。 */
export function WebUpdateNotice() {
  const outdated = useSyncExternalStore(subscribeWebBuild, webBuildOutdated);
  useEffect(() => subscribeConnection((connected) => { if (connected) probeWebBuild(); }), []);
  if (!outdated) return null;
  return (
    <div className="web-update-notice" role="status">
      Navi 已更新
      <button type="button" onClick={() => window.location.reload()}>刷新</button>
    </div>
  );
}
