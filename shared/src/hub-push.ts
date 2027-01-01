// 手机系统通知（docs/hub.md 第 17 节）的几份形状：本机把通知交给 Hub、手机在 Hub 上登记、管理员配苹果的推送密钥。
// 放在 hub.ts 外面只因为那一份已经够长；引用走 `@navi/shared/hub-push`。
import type { TaskNotifyKind } from "./events.ts";

/** 本机 → Hub 的那个地址。老 Hub 没有它，答 404。 */
export const HUB_NOTIFY_PATH = "/_hub/notify";

/** 官方 iPhone 应用的 bundle id，也就是推送的 topic。 */
export const PUSH_TOPIC = "dev.navi.mobile";

/** 一条通知从事情发生起算，本机最多替它等这么久；Hub 收到更早的也不发。 */
export const HUB_NOTICE_TTL_MS = 60 * 60_000;

/** 交出去以后，Hub 和苹果从事情发生起替它留多久（手机不在线、苹果一时不收）。 */
export const HUB_PUSH_TTL_MS = 4 * 60 * 60_000;

/** 一次最多交几条。 */
export const HUB_NOTICE_BATCH = 20;

/** 一次最多撤几条。 */
export const HUB_WITHDRAW_BATCH = 200;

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
  /** 交过（或者可能交到了）的通知里不用再发的那几条的 `id`：还排着的扔掉，还没到的到了也不发。老 Hub 不看这一项。 */
  withdrawn?: string[];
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

/** `wanted`：Hub 有路可发、这台电脑的主人名下也有手机开了通知。false 时本机不必把内容送来。 */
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

/** 登记着的一部手机。令牌和发送凭证只进不出，任何接口都不回。 */
export interface PushDeviceView {
  id: string;
  name: string;
  environment: PushEnvironment;
  registeredAt: string;
  /** 登记的是不是此刻走的那条路。换了密钥、换了中转以后是 false，手机打开一次应用就换过来。 */
  current: boolean;
}

/**
 * `GET /api/hub/push`。`reason`：没准备好是因为没有路可发（没配密钥、也关了中转）、苹果不认配着的那一把，还是中转不给这台 Hub 发。
 */
export interface PushStatus {
  ready: boolean;
  reason: "unconfigured" | "key_rejected" | "relay_refused" | null;
  /**
   * 经中转发：手机先到 `url` 登记（shared/src/push-relay.ts），把换到的凭证交回来。`hub` 是这台 Hub 的公钥。null = 直接把苹果的令牌
   * 登记给这台 Hub。老 Hub 没有这一项。
   */
  relay: { url: string; hub: string } | null;
  /** `relay_refused` 时中转为什么不发，给人看的。 */
  detail: string | null;
  /** 我名下登记着的手机，新的在前。 */
  devices: PushDeviceView[];
}

/**
 * `POST /api/hub/push/devices`，应答是 `PushDeviceView`。同一个令牌再登记是更新，不出第二份；换了账号登记只归新的那个。
 * `replaces`：这部手机上一次登记拿到的 id，系统换了令牌时带上，原来那份就地换掉。
 */
export interface PushRegisterRequest {
  /** 苹果给的令牌。经中转时不给，给 `relay`。 */
  token?: string;
  relay?: { url: string; grant: string };
  environment: PushEnvironment;
  name: string;
  /** 手机的 X25519 公钥（32 字节的 base64）：通知内容拿它加密。老应用没有，收到的通知里不带内容。 */
  sealKey?: string;
  /** 应用的 bundle id，不给按官方应用算。 */
  topic?: string;
  replaces?: string;
}

/** 登记时 409 答复里的 `code`：交来的凭证这台 Hub 放弃过，不再收。手机重新向中转要一份再来。 */
export const GRANT_RELEASED = "grant_released";

/** `POST /api/hub/push/devices/:id/test`。`removed`：这部手机的令牌或者凭证失效了，登记已经删掉。 */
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
