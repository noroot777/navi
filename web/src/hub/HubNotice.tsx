import { useState, useSyncExternalStore } from "react";
import { openMachine } from "../lib/hubMachine.ts";
import { hubPresence, subscribeHubPresence } from "./hubPresence.ts";
import { hubOfflineLine, hubVersionGap } from "./hubVersion.ts";
import "./hub.css";

const GAP_TEXT = {
  localNewer: "这台 Hub 比你的 Navi 旧，账号相关功能可能不全，请管理员升级 Hub",
  localTooOld: "你的 Navi 太旧了，这台 Hub 只兼容最近 10 个版本：请升级 Navi",
} as const;

/**
 * 经 Hub 打开时页顶那一句（docs/hub.md 第 8 节、5.4、6.7）：本机不在线、网址指不到哪一台 > 两边版本差太多，同一时刻只说一句。
 * 不在线那句连回来就自己消失；版本那句能关，关到这对版本变了为止（同一个页面里）。
 */
export function HubNotice() {
  const presence = useSyncExternalStore(subscribeHubPresence, hubPresence);
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (!presence) return null;
  const offline = hubOfflineLine(presence);
  if (offline) {
    return (
      <div className="hub-notice" role="status">
        {offline}
        {!presence.bound && <button type="button" onClick={() => window.location.reload()}>刷新</button>}
        {presence.bound && presence.pick !== "ok" && <button type="button" onClick={() => openMachine(null)}>换一台打开</button>}
      </div>
    );
  }
  const gap = hubVersionGap(presence.hubVersion, presence.version);
  const pair = `${presence.hubVersion}/${presence.version}`;
  if (!gap || dismissed === pair) return null;
  return (
    <div className="hub-notice" role="status">
      {GAP_TEXT[gap]}
      <button type="button" className="hub-notice__close" onClick={() => setDismissed(pair)}>知道了</button>
    </div>
  );
}
