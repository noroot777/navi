// 设置 → Hub 那一行状态怎么说（docs/hub.md 5.5、第 8 节）。纯函数，回归 test:hub-view 钉住。
import { isOfficialVersion, type HubConnectionView } from "@navi/shared/hub";

/** 「3 分钟」「2 小时」「1 天」：连上了多久。 */
export function spanLabel(fromIso: string | null, now: number): string | null {
  const from = fromIso ? Date.parse(fromIso) : NaN;
  if (!Number.isFinite(from)) return null;
  const minutes = Math.max(0, Math.floor((now - from) / 60_000));
  if (minutes < 1) return "不到 1 分钟";
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} 小时` : `${Math.floor(hours / 24)} 天`;
}

export type TunnelTone = "green" | "amber" | "red" | "neutral";

/** 证书和代理的问题自己好不了，标题直接说是哪一种（docs/hub.md 第 9 节）；别的失败多半是一时的，照常说连不上 / 正在连接。 */
const FAILURE_HEADLINE: Partial<Record<NonNullable<HubConnectionView["tunnel"]["errorKind"]>, string>> = { cert: "证书不受信", proxy: "代理不通" };

/**
 * 隧道此刻的状态：`text` 是那一行的主句，`detail` 是小字：缺哪一版界面、连了多久、第几次重试、出错原文、
 * 上次为什么断。Hub 上没有这一版界面时，主句先说影响（网页打不开），缺的是哪一版放小字；官方版本 Hub 会在
 * 第一次打开网页时自己下载（5.3），不当成问题。
 */
export function tunnelSummary(view: Pick<HubConnectionView, "enabled" | "tunnel" | "web">, now: number): { tone: TunnelTone; text: string; detail: string[] } {
  const { tunnel, web } = view;
  const detail: string[] = [];
  const lastDrop = tunnel.lastDisconnect ? `上次断开：${tunnel.lastDisconnect.why}` : null;
  if (!view.enabled) return { tone: "neutral", text: "已断开", detail };
  switch (tunnel.state) {
    case "connected": {
      const span = spanLabel(tunnel.since, now);
      const missing = web.webOnHub === false && web.version && web.webHash ? { version: web.version, webHash: web.webHash } : null;
      const downloads = missing !== null && isOfficialVersion(missing.version);
      if (downloads) detail.push("第一次从 Hub 打开网页时，Hub 会自动下载这一版界面");
      else if (missing) detail.push(`Hub 上还缺这一版界面：${missing.version} · ${missing.webHash.slice(0, 12)}`);
      const line = [span ? `已连 ${span}` : "", tunnel.transport === "ws" ? "走备用通道（WebSocket）" : ""].filter(Boolean).join(" · ");
      if (line) detail.push(line);
      if (lastDrop) detail.push(lastDrop);
      return missing && !downloads ? { tone: "amber", text: "已连接，但网页还打不开", detail } : { tone: "green", text: "已连接", detail };
    }
    case "connecting": {
      const retry = tunnel.nextRetryAt ? Math.max(0, Math.ceil((Date.parse(tunnel.nextRetryAt) - now) / 1000)) : null;
      if (tunnel.lastError) detail.push(tunnel.lastError);
      else if (lastDrop) detail.push(lastDrop);
      const attempt = tunnel.attempt > 0 ? `第 ${tunnel.attempt} 次` : "";
      const wait = retry !== null && Number.isFinite(retry) && retry > 0 ? `${retry} 秒后重试` : "";
      const note = [attempt, wait].filter(Boolean).join("，");
      const failure = tunnel.lastError && tunnel.errorKind ? FAILURE_HEADLINE[tunnel.errorKind] : undefined;
      if (failure) return { tone: "red", text: `${failure}（正在重试${note ? `，${note}` : ""}）`, detail };
      return { tone: "amber", text: `正在连接${note ? `（${note}）` : ""}`, detail };
    }
    case "refused":
      if (tunnel.lastError) detail.push(tunnel.lastError);
      return { tone: "red", text: "被 Hub 拒绝", detail };
    case "error":
      if (tunnel.lastError) detail.push(tunnel.lastError);
      return { tone: "red", text: (tunnel.errorKind && FAILURE_HEADLINE[tunnel.errorKind]) ?? "连不上", detail };
    default:
      if (lastDrop) detail.push(lastDrop);
      return { tone: "neutral", text: "未连接", detail };
  }
}
