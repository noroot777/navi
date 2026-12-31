// 推送中转（docs/hub.md 17.6）的几份形状。苹果只认应用发布者那个团队的密钥，所以自建的 Hub 把加密好的通知交给一台配了密钥、
// 打开了「替别的 Hub 转发」的 Hub，由它发给苹果。中转只有 `push.<主域名>` 上的这几条接口，全是 POST。
//
//  手机 → 中转：登记（`RELAY_PHONES_PATH`）、报验证码（`…/confirm`）、作废（`…/revoke`）
//  Hub  → 中转：`RELAY_HUB_PATH`，机器身份签名；做什么写在签名盖住的 `payload` 里
import type { PushEnvironment } from "./hub-push.ts";

/** 缺省用哪个中转。仓库里只在这里写；手机从自己的 Hub 问到地址。 */
export const DEFAULT_PUSH_RELAY = "https://push.navi.gogogo.abrdns.com";

export const RELAY_PHONES_PATH = "/v1/phones";
export const RELAY_CONFIRM_PATH = "/v1/phones/confirm";
export const RELAY_REVOKE_PATH = "/v1/phones/revoke";
export const RELAY_HUB_PATH = "/v1/hub";

/** 中转只在这个主机名上应答。公网地址是 IP 的 Hub 开不了，回 null。 */
export function relayHostOf(hubPublicUrl: string): string | null {
  try {
    return new URL(`https://push.${new URL(hubPublicUrl).hostname.replace(/\.$/, "")}`).hostname;
  } catch {
    return null;
  }
}

/**
 * 手机登记。`hub`：凭证给哪台 Hub 用（它的机器公钥，手机从 `GET /api/hub/push` 拿到），别的 Hub 拿去发不了。带着还算数的
 * `grant` 和 `secret` 就只是续一下；不然中转往这个令牌发一条带验证码的通知，手机收到了报回来才算数。
 */
export interface RelayRegisterRequest {
  token: string;
  environment: PushEnvironment;
  /** 应用的 bundle id。中转只有官方应用的密钥。 */
  topic: string;
  hub: string;
  grant?: string;
  secret?: string;
}
export type RelayRegisterResult = { grant: string } | { challenge: string };

export interface RelayConfirmRequest {
  challenge: string;
  code: string;
}

/** `grant` 交给自己的 Hub；`secret` 只留在手机上，续和作废都凭它。 */
export interface RelayGrant {
  grant: string;
  secret: string;
}

/** `ping`：这台 Hub 此刻用不用得了。`drop`：这份凭证不要了。 */
export type RelayHubCall =
  | { op: "ping" }
  | { op: "drop"; grant: string }
  | {
    op: "send";
    grant: string;
    /** UUID，重试沿用：发成过的不再发。 */
    id: string;
    collapseId: string;
    expiresAt: number;
    sealed: string;
  };

export interface RelayHubRequest {
  publicKey: string;
  ts: number;
  nonce: string;
  /** `RelayHubCall` 的 JSON 原文。 */
  payload: string;
  signature: string;
}

export function relayHubCanonical(input: { relayHost: string; ts: number; nonce: string; fingerprint: string; payloadHash: string }): string {
  return ["navi-push-relay-v1", input.relayHost, String(input.ts), input.nonce, input.fingerprint, input.payloadHash].join("\n");
}

/** 中转不办时，答复里的 `code`。`error` 是给人看的那一句，手机照着显示。 */
export type RelayRefusal =
  /** 中转没有开。 */
  | "closed"
  /** 这台 Hub 被停用了。 */
  | "banned"
  | "limited"
  /** 没有这份凭证：作废了、令牌失效了，或者不是给这台 Hub 的。 */
  | "gone"
  /** 苹果不认中转的密钥。 */
  | "key"
  /** 中转连不上苹果。 */
  | "apple"
  /** 苹果不收这一条。 */
  | "refused"
  | "clock"
  | "replayed"
  /** 请求本身不对：缺字段、签名验不过、太大。 */
  | "invalid";

export interface RelayRefused {
  error: string;
  code: RelayRefusal;
  /** 秒。 */
  retryAfter?: number;
}

// ── 管理员（`/api/hub/push/relay*`）──────────────────────────────────────────────────────────

/** `GET /api/hub/push/relay`。老 Hub 没有它，答 404。 */
export interface PushRelayView {
  /** 经哪个中转发。配了自己的密钥时用不上。 */
  url: string;
  isDefault: boolean;
  enabled: boolean;
  /** 最近一次为什么没用成。 */
  problem: string | null;
  serving: {
    on: boolean;
    /** 对外的地址；公网地址是 IP 的开不了，是 null。 */
    url: string | null;
    /** 最近 7 天。 */
    sent: number;
    failed: number;
  };
}

/** `PATCH /api/hub/push/relay`。`url` 空串 = 用回缺省的。 */
export interface PushRelayPatch {
  enabled?: boolean;
  url?: string;
}

/** `GET /api/hub/push/relay/usage`：替谁转发了多少，最近 7 天。 */
export interface RelayUsage {
  reasons: { code: RelayRefusal; count: number }[];
  hubs: { fingerprint: string; phones: number; sent: number; failed: number; banned: boolean }[];
}
