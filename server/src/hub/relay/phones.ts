// 手机 → 中转（docs/hub.md 17.6）：登记、报验证码、作废。
//
// 这里没有账号，凭什么信「这个令牌是你的」：往它发一条带验证码的通知，只有装着应用的那部手机收得到，报回来才给发送凭证。凭证写死
// 给哪台 Hub 用，换 Hub 要手机自己再来一次。验证码只在内存里：重启了手机重来一次就是。
import { createPublicKey, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { PUSH_TOPIC, type PushEnvironment } from "@navi/shared/hub-push";
import type { RelayGrant, RelayRegisterResult } from "@navi/shared/push-relay";
import { fingerprintOf } from "../../handoff-identity.js";
import type { ApnsClient } from "../push/apns.js";
import type { PushKey } from "../push/key.js";
import { noteKeyOutcome } from "../push/key-health.js";
import { RateWindow } from "../push/rate-window.js";
import { refusalOf, Refused } from "./replies.js";
import { servingKey } from "./serving.js";
import { isBanned, issueGrant, renewGrant, revokeGrant } from "./store.js";

const CHALLENGE_MS = 3 * 60_000;
const MAX_TRIES = 3;
const MAX_CHALLENGES = 2_000;
const TOKEN_CHALLENGES = { max: 5, windowMs: 10 * 60_000 };
const SOURCE_CHALLENGES = { max: 30, windowMs: 10 * 60_000 };

type Phone = { token: string; environment: PushEnvironment; hub: string };
type Challenge = Phone & { code: string; expiresAt: number; tries: number };

const isText = (value: unknown, max = 200): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

/** Hub 的机器公钥 → 指纹。不是 ed25519 公钥的回 null。 */
function hubOf(publicKey: unknown): string | null {
  if (!isText(publicKey)) return null;
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    return key.asymmetricKeyType === "ed25519" ? fingerprintOf(key.export({ format: "der", type: "spki" }).toString("base64")) : null;
  } catch {
    return null;
  }
}

function phoneOf({ token, environment, hub }: Record<string, unknown>): Phone {
  if (!isText(token, 400) || !/^(?:[0-9a-fA-F]{2}){32,200}$/.test(token)) throw new Refused("invalid", { error: "token 要是苹果给的推送令牌（十六进制）" });
  if (environment !== "development" && environment !== "production") throw new Refused("invalid", { error: "environment 只能是 development 或 production" });
  const fingerprint = hubOf(hub);
  if (!fingerprint) throw new Refused("invalid", { error: "hub 要是那台 Hub 的公钥" });
  return { token: token.toLowerCase(), environment, hub: fingerprint };
}

export class RelayPhones {
  private readonly challenges = new Map<string, Challenge>();
  private readonly byToken = new RateWindow(TOKEN_CHALLENGES);
  private readonly bySource = new RateWindow(SOURCE_CHALLENGES);

  constructor(private readonly apns: ApnsClient, private readonly log: (reason: string) => void) {}

  async register(body: Record<string, unknown>, source: string): Promise<RelayRegisterResult> {
    const phone = phoneOf(body);
    // 密钥只管得着官方应用。
    if (body.topic !== PUSH_TOPIC) throw new Refused("invalid", { error: "自己编译的应用经不了推送中转：在自己的 Hub 上配自己的苹果推送密钥" });
    const key = await this.allowed(phone.hub);
    if (isText(body.grant) && isText(body.secret) && await renewGrant({ ...phone, grant: body.grant, secret: body.secret })) return { grant: body.grant };
    this.sweep();
    for (const [window, who] of [[this.byToken, phone.token], [this.bySource, source]] as const) {
      if (!window.take(who)) throw new Refused("limited", { retryAfter: window.retryAfter(who) });
    }
    if (this.challenges.size >= MAX_CHALLENGES) throw new Refused("limited", { retryAfter: 60 });
    return { challenge: await this.challenge(key, phone) };
  }

  async confirm({ challenge, code }: Record<string, unknown>): Promise<RelayGrant> {
    this.sweep();
    const waiting = isText(challenge) ? this.challenges.get(challenge) : undefined;
    if (!waiting || !isText(code)) throw new Refused("gone", { error: "验证码过期了，再试一次" });
    const [given, sent] = [Buffer.from(code), Buffer.from(waiting.code)];
    const same = given.length === sent.length && timingSafeEqual(given, sent);
    if (same || ++waiting.tries >= MAX_TRIES) this.challenges.delete(challenge as string);
    if (!same) throw new Refused("refused", { error: "验证码不对" });
    const { token, environment, hub } = waiting;
    await this.allowed(hub);
    return issueGrant({ token, environment, hub });
  }

  /** 中转关掉以后也收：手机不要了的，早点删掉。 */
  async revoke({ grant, secret }: Record<string, unknown>): Promise<void> {
    if (isText(grant) && isText(secret)) await revokeGrant(grant, secret);
  }

  private async allowed(hub: string): Promise<PushKey> {
    if (await isBanned(hub)) throw new Refused("banned");
    const key = await servingKey();
    if (typeof key === "string") throw new Refused(key);
    return key;
  }

  private async challenge(key: PushKey, { token, environment, hub }: Phone): Promise<string> {
    const [challenge, code] = [randomBytes(16).toString("hex"), randomBytes(16).toString("hex")];
    // 先记下再发：通知可能比这边的答复先到手机。
    this.challenges.set(challenge, { token, environment, hub, code, expiresAt: Date.now() + CHALLENGE_MS, tries: 0 });
    const outcome = await this.apns.send(key, {
      token, environment, topic: PUSH_TOPIC, id: randomUUID(), collapseId: "navi-relay", expiresAt: Date.now() + CHALLENGE_MS,
      // 应用开着时不弹（ios/App/ApplePhone.swift）；正好切走了，也只安静地进通知中心。
      payload: JSON.stringify({ aps: { alert: { title: "Navi", body: "正在打开通知" }, "interruption-level": "passive" }, relay: { challenge, code } }),
    }, async () => {
      const now = await servingKey();
      return typeof now !== "string" && now.updatedAt === key.updatedAt;
    });
    await noteKeyOutcome(key, { environment, topic: PUSH_TOPIC }, outcome);
    if (outcome.kind === "sent") return challenge;
    this.challenges.delete(challenge);
    if (outcome.kind === "refused") this.log(`苹果没有收验证码（${outcome.status} ${outcome.reason}）`);
    const refusal = outcome.kind === "withheld" ? "closed" : refusalOf(outcome);
    throw new Refused(refusal === "gone" ? "refused" : refusal, refusal === "gone" ? { error: "苹果不认这部手机的推送令牌，重新打开 Navi 再试" } : {});
  }

  private sweep(): void {
    for (const [id, { expiresAt }] of this.challenges) if (expiresAt <= Date.now()) this.challenges.delete(id);
  }
}
