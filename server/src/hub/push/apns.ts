// Hub → 苹果（docs/hub.md 17.5）：HTTP/2 POST，用 `.p8` 密钥签 ES256 令牌。只用 Node 自带的 http2 和 crypto。
//
//  · 令牌（JWT）：苹果要求最多 20 分钟换一次、至少 60 分钟换一次，这里 50 分钟一换；中间都复用同一个。
//  · 连接：每种环境一条，一直复用。换了密钥就换连接 —— 苹果不收同一条连接上两把密钥签的令牌。新连接在第一条发成之前苹果
//    只许一条流，所以先等到它的 SETTINGS 再发，多出来的由 http2 自己排队。
//  · 复用的连接可能早被中间的设备悄悄掐了：在旧连接上没发成，换一条新的再试一次。apns-id 和 collapse-id 都不变，手机上
//    不会多一条。
//
// 这里只管一次发送的结果；重试多久、删不删登记在 dispatcher.ts。结果和报错里不带令牌、密钥和通知内容。
import http2, { type ClientHttp2Session } from "node:http2";
import { sign } from "node:crypto";
import { clearEnv, readEnv } from "@navi/shared/env-names";
import { PUSH_TOPIC, type PushEnvironment } from "@navi/shared/hub-push";
import type { PushKey } from "./key.js";

// 测试把两个地址换成本机的假 APNs（「生产,开发」，test-hub-push.ts）。读完就清掉，不往子进程里漏。
const [testProduction, testDevelopment] = (readEnv(process.env, "NAVI_TEST_APNS_ORIGINS") ?? "").split(",");
clearEnv(process.env, "NAVI_TEST_APNS_ORIGINS");
const ORIGINS: Record<PushEnvironment, string> = {
  production: testProduction || "https://api.push.apple.com",
  development: testDevelopment || testProduction || "https://api.sandbox.push.apple.com",
};

const TIMEOUT_MS = 15_000;
const IDLE_MS = 5 * 60_000;
const JWT_RENEW_MS = 50 * 60_000;
/** 苹果嫌签得太勤（TooManyProviderTokenUpdates）的门槛：比这还新的令牌被说过期，重签也没用，是时钟不准。 */
const JWT_MIN_AGE_MS = 20 * 60_000;

export type ApnsMessage = {
  environment: PushEnvironment;
  token: string;
  /** apns-id，UUID。 */
  id: string;
  collapseId: string;
  /** 毫秒：手机不在线时，苹果替它留到这一刻。 */
  expiresAt: number;
  payload: string;
};

export type ApnsOutcome =
  | { kind: "sent" }
  /** 苹果答了、不收。`timestamp`：410 时，苹果确认令牌失效的时刻（毫秒）。 */
  | { kind: "refused"; status: number; reason: string; timestamp: number | null }
  | { kind: "unreachable"; detail: string }
  /** 连上了、发之前 `gate` 说不该发了。 */
  | { kind: "withheld" };

/** 建连接可能要好几秒，这中间账号停用、解绑、换了密钥都会让这一条不该再发：真要发的那一刻再问一次。 */
type Gate = () => Promise<boolean>;

type Channel = { session: ClientHttp2Session; keyVersion: string; ready: Promise<void>; served: boolean };

export class ApnsClient {
  private channels = new Map<PushEnvironment, Channel>();
  private jwt: { keyVersion: string; value: string; signedAt: number } | null = null;

  async send(key: PushKey, message: ApnsMessage, gate: Gate): Promise<ApnsOutcome> {
    const reused = this.channels.get(message.environment)?.served ?? false;
    let outcome = await this.once(key, message, gate);
    if (outcome.kind === "unreachable" && reused) outcome = await this.once(key, message, gate);
    if (outcome.kind === "refused" && outcome.reason === "ExpiredProviderToken" && this.jwt && Date.now() - this.jwt.signedAt > JWT_MIN_AGE_MS) {
      this.jwt = null;
      outcome = await this.once(key, message, gate);
    }
    return outcome;
  }

  close(): void {
    for (const channel of this.channels.values()) channel.session.destroy();
    this.channels.clear();
  }

  private token(key: PushKey): string {
    if (this.jwt?.keyVersion === key.updatedAt && Date.now() - this.jwt.signedAt < JWT_RENEW_MS) return this.jwt.value;
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const signedAt = Date.now();
    const body = `${part({ alg: "ES256", kid: key.keyId })}.${part({ iss: key.teamId, iat: Math.floor(signedAt / 1000) })}`;
    const signature = sign("sha256", Buffer.from(body), { key: key.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    this.jwt = { keyVersion: key.updatedAt, value: `${body}.${signature}`, signedAt };
    return this.jwt.value;
  }

  private channel(environment: PushEnvironment, keyVersion: string): Channel {
    const current = this.channels.get(environment);
    if (current && current.keyVersion === keyVersion && !current.session.closed && !current.session.destroyed) return current;
    // 上一把密钥的连接：不再接新的，在途的让它收完。
    current?.session.close();
    const session = http2.connect(ORIGINS[environment]);
    const drop = () => { if (this.channels.get(environment)?.session === session) this.channels.delete(environment); };
    const ready = new Promise<void>((resolve, reject) => {
      session.once("remoteSettings", () => resolve());
      session.once("error", reject);
      session.once("close", () => reject(new Error("连接被关掉了")));
    });
    // 没人等着它的时候（请求先超时了）也不能变成没人接的拒绝。
    ready.catch(() => {});
    session.on("error", drop);
    session.on("goaway", drop);
    session.on("close", drop);
    session.setTimeout(IDLE_MS, () => session.close());
    session.unref();
    const channel: Channel = { session, keyVersion, ready, served: false };
    this.channels.set(environment, channel);
    return channel;
  }

  private once(key: PushKey, message: ApnsMessage, gate: Gate): Promise<ApnsOutcome> {
    return new Promise((resolve) => {
      let channel: Channel;
      let done = false;
      const settle = (outcome: ApnsOutcome) => {
        if (done) return;
        done = true;
        clearTimeout(deadline);
        resolve(outcome);
      };
      const failed = (error: unknown) => settle({ kind: "unreachable", detail: netDetail(error) });
      const deadline = setTimeout(() => {
        settle({ kind: "unreachable", detail: `${TIMEOUT_MS / 1000} 秒没有答复` });
        // 这条连接多半已经死了：一起扔掉，下一次用新的。
        channel?.session.destroy();
      }, TIMEOUT_MS);
      try {
        channel = this.channel(message.environment, key.updatedAt);
      } catch (error) {
        failed(error);
        return;
      }
      channel.ready.then(gate).then((wanted) => {
        if (done) return;
        if (!wanted) return settle({ kind: "withheld" });
        const stream = channel.session.request({
          ":method": "POST",
          ":path": `/3/device/${message.token}`,
          authorization: `bearer ${this.token(key)}`,
          "content-type": "application/json",
          "apns-topic": PUSH_TOPIC,
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-id": message.id,
          "apns-collapse-id": message.collapseId,
          "apns-expiration": String(Math.floor(message.expiresAt / 1000)),
        });
        let status = 0;
        let text = "";
        stream.setEncoding("utf8");
        stream.on("response", (headers) => { status = Number(headers[":status"]) || 0; });
        stream.on("data", (chunk: string) => { if (text.length < 4_096) text += chunk; });
        stream.on("error", failed);
        stream.on("close", () => {
          if (!status) return failed(new Error("连接断了"));
          channel.served = true;
          if (status === 200) return settle({ kind: "sent" });
          let body: { reason?: unknown; timestamp?: unknown } | null = null;
          try { body = JSON.parse(text); } catch { /* 中间一层回的，不是苹果的话 */ }
          const reason = typeof body?.reason === "string" && /^[A-Za-z]{1,60}$/.test(body.reason) ? body.reason : `HTTP ${status}`;
          settle({ kind: "refused", status, reason, timestamp: typeof body?.timestamp === "number" ? body.timestamp : null });
        });
        stream.end(message.payload);
      }).catch(failed);
    });
  }
}

function netDetail(error: unknown): string {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  return code ?? message ?? "未知错误";
}

/** 拿到结果以后该怎么办。 */
type ApnsVerdict = "sent" | "device_gone" | "key_rejected" | "retry" | "drop";

const KEY_PROBLEMS: Record<string, string> = {
  InvalidProviderToken: "苹果不认这把密钥：Key ID、Team ID 和密钥文件对不上，或者它已经在开发者后台被撤销了",
  MissingProviderToken: "苹果不认这把密钥",
  ExpiredProviderToken: "苹果说签名过期了：这台 Hub 服务器的时钟不准",
  BadEnvironmentKeyIdInToken: "这把密钥只能用在另一种环境：在开发者后台建一把 Sandbox 和 Production 都能用的",
  TopicDisallowed: `这把密钥不能给 ${PUSH_TOPIC} 发通知：它不属于这个应用所在的开发者团队`,
  BadTopic: `这把密钥不能给 ${PUSH_TOPIC} 发通知`,
  Forbidden: "苹果拒绝了这把密钥",
};
const DEVICE_GONE = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered", "ExpiredToken"]);

export function verdictOf(outcome: ApnsOutcome): ApnsVerdict {
  if (outcome.kind === "sent") return "sent";
  if (outcome.kind === "unreachable") return "retry";
  if (outcome.kind === "withheld") return "drop";
  if (outcome.status === 410 || DEVICE_GONE.has(outcome.reason)) return "device_gone";
  if (outcome.reason in KEY_PROBLEMS) return "key_rejected";
  if (outcome.status === 429 || outcome.status >= 500 || outcome.reason === "UnrelatedKeyIdInToken" || outcome.reason === "IdleTimeout") return "retry";
  return "drop";
}

/** 没发成的原因，说给人听（设置页、测试通知）。 */
export function explainOutcome(outcome: Exclude<ApnsOutcome, { kind: "sent" }>): string {
  if (outcome.kind === "withheld") return "这部手机的登记或者推送密钥刚刚变了，再试一次";
  if (outcome.kind === "unreachable") return `Hub 连不上苹果的推送服务器（${outcome.detail}）：确认这台服务器能连出到 api.push.apple.com:443`;
  if (verdictOf(outcome) === "device_gone") return "这部手机的登记已经失效：在手机上重新打开通知";
  if (outcome.status === 429) return "苹果说发得太勤了，过一会儿再试";
  return KEY_PROBLEMS[outcome.reason] ?? `苹果没有收（${outcome.reason}）`;
}
