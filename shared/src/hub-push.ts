// 手机系统通知（docs/hub.md 第 17 节）的几份形状：本机把通知交给 Hub、手机在 Hub 上登记、管理员配苹果的推送密钥。
// 放在 hub.ts 外面只因为那一份已经够长；引用走 `@navi/shared/hub-push`。
import type { TaskNotifyKind } from "./events.ts";

/** 本机 → Hub 的那个地址。老 Hub 没有它，答 404。 */
export const HUB_NOTIFY_PATH = "/_hub/notify";

/** iPhone 应用的 bundle id，也就是推送的 topic。 */
export const PUSH_TOPIC = "dev.navi.mobile";

/** 一条通知从事情发生起算，本机最多替它等这么久；Hub 收到更早的也不发。 */
export const HUB_NOTICE_TTL_MS = 60 * 60_000;

/** 一次最多交几条。 */
export const HUB_NOTICE_BATCH = 20;

/** 一条要弹的通知。字段同 `task.notify`；`id` 每次发生各一个，重试沿用，Hub 据此只发一次。 */
export interface HubNotice {
  id: string;
  /** 事情发生的时刻（ISO）。 */
  at: string;
  taskId: string;
  projectId: string;
  kind: TaskNotifyKind;
  title: string;
  subtitle: string;
  body: string;
}

/** 签名盖住的那一段正文（`HubNotifyRequest.payload` 解开）。`notices` 为空 = 只问一句要不要送。 */
export interface HubNotifyPayload {
  notices: HubNotice[];
}

/**
 * `POST /_hub/notify`。身份就是绑定时的机器身份：`publicKey` 验签，算出来的指纹在 Hub 上绑在谁名下，通知就是谁的 ——
 * 请求里没有账号这一项。`payload` 是 JSON 原文，签名盖的是它的 sha256。
 */
export interface HubNotifyRequest {
  publicKey: string;
  /** 本机认为自己是哪一条绑定；旧数据里没有绑定号时是 null。 */
  bindingId: string | null;
  ts: number;
  nonce: string;
  payload: string;
  signature: string;
}

/** `wanted`：Hub 配了密钥、这台电脑的主人名下也有手机开了通知。false 时本机不必把内容送来。 */
export interface HubNotifyResult {
  ok: true;
  wanted: boolean;
}

/** 签名没问题、但这台机器此刻没有生效的绑定（解绑、换绑、账号停用）时的 403 正文：本机据此丢掉排着的，不再重试。 */
export interface HubNotifyUnbound {
  error: string;
  notify: "unbound";
}

/** `/_hub/notify` 的签名原文。`payloadHash` 是 payload 原文的 sha256 hex。 */
export function hubNotifyCanonical(input: { hubHost: string; ts: number; nonce: string; fingerprint: string; bindingId: string | null; payloadHash: string }): string {
  return ["navi-hub-notify-v1", input.hubHost, String(input.ts), input.nonce, input.fingerprint, input.bindingId ?? "", input.payloadHash].join("\n");
}

// ── 手机（`/api/hub/push*`，Hub 自己处理，电脑不在线也能用）────────────────────────────────────────

/** 装的是哪一种包：Xcode 直接装的是 development，TestFlight 和 App Store 是 production。两种令牌不通用。 */
export type PushEnvironment = "development" | "production";

/** 登记着的一部手机。令牌只进不出，任何接口都不回。 */
export interface PushDeviceView {
  id: string;
  name: string;
  environment: PushEnvironment;
  registeredAt: string;
}

/** `GET /api/hub/push`。`reason`：没准备好是因为没配密钥，还是苹果不认配着的那一把。 */
export interface PushStatus {
  ready: boolean;
  reason: "unconfigured" | "key_rejected" | null;
  /** 我名下登记着的手机，新的在前。 */
  devices: PushDeviceView[];
}

/**
 * `POST /api/hub/push/devices`，应答是 `PushDeviceView`。同一个令牌再登记是更新，不出第二份；换了账号登记只归新的那个。
 * `replaces`：这部手机上一次登记拿到的 id，系统换了令牌时带上，原来那份就地换掉。
 */
export interface PushRegisterRequest {
  token: string;
  environment: PushEnvironment;
  name: string;
  replaces?: string;
}

/** `POST /api/hub/push/devices/:id/test`。`removed`：苹果说这部手机的令牌失效了，登记已经删掉。 */
export type PushTestResult = { ok: true } | { ok: false; error: string; removed: boolean };

// ── 管理员（`/api/hub/push/key`）──────────────────────────────────────────────────────────────

/** 私钥不回。`problem`：苹果最近一次不认这把密钥的原因，发成过一次就清掉。 */
export interface PushKeyView {
  configured: boolean;
  keyId: string | null;
  teamId: string | null;
  updatedAt: string | null;
  problem: string | null;
}

/** `PUT /api/hub/push/key`。`p8` 是文件原文；已经配过、只改两个编号时可以不带。 */
export interface PushKeyRequest {
  p8?: string;
  keyId: string;
  teamId: string;
}
