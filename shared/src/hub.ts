// Hub 账号层的接口形状（docs/hub.md 6.1、10.5）：绑定码、绑定、本机交来的绑定请求。
//
// 浏览器 ↔ Hub 走 `/api/hub/*`，本机 ↔ Hub 走 `/_hub/*`（本机连接器那一侧由第 14 节第 6 条做）。
// 运行时函数只能走子路径 `@navi/shared/hub` 引用（理由同 multiuser.ts）。

/** `POST /api/hub/bind-code` 的应答：登录 Hub 的人拿去填进本机「设置 → Hub」的一次性码。 */
export interface HubBindCode {
  code: string;
  /** ISO 时间。10 分钟有效，用过一次即作废；同一个人再要一个，旧的作废。 */
  expiresAt: string;
}

/** 一条「Hub 账号 ↔ 本机」的绑定。第一期一个账号只绑一台本机，新绑的顶掉旧的（6.1）。 */
export interface HubBindingView {
  userId: string;
  userName: string;
  /** 本机机器身份（ed25519 公钥的 SPKI DER）的 sha256 hex，与接力用的是同一把（handoff-identity.ts）。 */
  fingerprint: string;
  /** 给人看的短指纹，同 `shortFingerprint`。 */
  shortFingerprint: string;
  /** 本机自报的机器名，只给人认，不参与任何判定。 */
  machineName: string;
  boundAt: string;
  /** 隧道最近一次握手或心跳的时间；从没连上过是 null。由隧道那一层写（第 14 节第 5 条）。 */
  lastSeenAt: string | null;
  /** 最近一次握手时本机报的版本，同上。 */
  lastVersion: string | null;
}

/**
 * 本机交给 `POST /_hub/bind` 的东西。`signature` 是本机私钥对 `hubBindCanonical(...)` 的 ed25519 签名
 * （base64）：码证明「登录 Hub 的那个人同意绑」，签名证明「交上来的这台机器持有这把私钥」。
 */
export interface HubBindRequest {
  code: string;
  /** ed25519 公钥，SPKI DER 的 base64。 */
  publicKey: string;
  /** 毫秒时间戳。Hub 只收前后 2 分钟以内的。 */
  ts: number;
  nonce: string;
  signature: string;
  machineName?: string;
}

/** `POST /_hub/bind` 的应答。 */
export interface HubBindResult {
  user: { id: string; name: string };
  fingerprint: string;
}

/**
 * 绑定签名覆盖的内容。带上 Hub 的主机名，这份签名就拿不到别的 Hub 去用；码只能用一次，同一台 Hub
 * 上重放也没用。改了格式就把版本号一起改掉。
 */
export function hubBindCanonical(input: { hubHost: string; ts: number; nonce: string; code: string }): string {
  return ["navi-hub-bind-v1", input.hubHost, String(input.ts), input.nonce, input.code].join("\n");
}
