// 别的 Hub → 中转（docs/hub.md 17.6）。凭据是那台 Hub 的机器身份签名，加上手机给它的发送凭证；凭证写死给哪台 Hub 用，别人拿去没用。
//
// 当场转手：苹果收没收，就在这一次请求里答，这里不排队、密文不落库。重试由发来的 Hub 管，号不变；发成过的号记着，再来直接答成了。
// 该不该发，交给苹果的前一刻再核一遍（开关、停用、凭证、密钥），做法同 push/dispatcher.ts。
import { createHash } from "node:crypto";
import { PUSH_TOPIC } from "@navi/shared/hub-push";
import { relayHubCanonical, type RelayHubRequest } from "@navi/shared/push-relay";
import { fingerprintOf, verifyWithPeerKey } from "../../handoff-identity.js";
import type { ApnsClient } from "../push/apns.js";
import type { PushKey } from "../push/key.js";
import { noteKeyOutcome } from "../push/key-health.js";
import { apnsPayload, SEALED_MAX } from "../push/payload.js";
import { RateWindow } from "../push/rate-window.js";
import { refusalOf, Refused } from "./replies.js";
import { servingKey } from "./serving.js";
import { countOutcome, dropDeadGrant, dropGrant, grantFor, isBanned, markUsed, touchGrant, wasUsed, type GrantRow } from "./store.js";

const TS_WINDOW_MS = 2 * 60_000;
/** 手机不在线时，最多让苹果留这么久。 */
const APNS_TTL_MS = 4 * 60 * 60_000;
const HUB_SENDS = { max: 1_200, windowMs: 10 * 60_000 };
const PHONE_SENDS = { max: 60, windowMs: 10 * 60_000 };
const MAX_INFLIGHT = 200;
const MAX_INFLIGHT_PER_HUB = 16;

type Send = { grant: string; id: string; collapseId: string; expiresAt: number; sealed: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const GRANT_RE = /^[\w-]{8,64}$/;

function sendOf({ grant, id, collapseId, expiresAt, sealed }: Record<string, unknown>): Send {
  if (!matches(grant, GRANT_RE) || !matches(id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i) || !matches(collapseId, /^[\w-]{1,64}$/)
    || typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) throw new Refused("invalid");
  if (!matches(sealed, /^[A-Za-z0-9+/]+={0,2}$/) || sealed.length % 4 || sealed.length > SEALED_MAX) throw new Refused("invalid", { error: "sealed 太长，或者不是 base64" });
  if (expiresAt <= Date.now()) throw new Refused("refused", { error: "这一条已经过期了" });
  return { grant, id: id.toLowerCase(), collapseId, expiresAt: Math.min(expiresAt, Date.now() + APNS_TTL_MS), sealed };
}

export class RelaySender {
  /** `<凭证>:<号>` → 正在发的那一次。同一条同时来两次，等同一个结果。 */
  private readonly inflight = new Map<string, { hub: string; done: Promise<void> }>();
  private readonly byHub = new RateWindow(HUB_SENDS);
  private readonly byPhone = new RateWindow(PHONE_SENDS);

  constructor(private readonly apns: ApnsClient, private readonly host: string, private readonly log: (reason: string) => void) {}

  /** 办成了就返回，不办抛 `Refused`。 */
  async handle(body: Record<string, unknown>): Promise<void> {
    const { publicKey, ts, nonce, payload, signature } = body as Partial<RelayHubRequest>;
    if (typeof publicKey !== "string" || typeof ts !== "number" || !Number.isFinite(ts) || !matches(nonce, /^[\w+/=-]{8,128}$/) || typeof payload !== "string" || typeof signature !== "string") throw new Refused("invalid");
    if (Math.abs(Date.now() - ts) > TS_WINDOW_MS) throw new Refused("clock");
    const hub = fingerprintOf(publicKey);
    const canonical = relayHubCanonical({ relayHost: this.host, ts, nonce, fingerprint: hub, payloadHash: createHash("sha256").update(payload).digest("hex") });
    if (!verifyWithPeerKey(publicKey, canonical, signature)) throw new Refused("invalid", { error: "签名验不过" });
    let call: unknown = null;
    try { call = JSON.parse(payload); } catch { /* 下面按读不懂答 */ }
    if (!isObject(call)) throw new Refused("invalid");
    // 中转关了、这台停用了也收：不要了的早点删掉。
    if (call.op === "drop") return matches(call.grant, GRANT_RE) ? dropGrant(hub, call.grant) : undefined;
    if (call.op === "ping") return void await this.allowed(hub);
    if (call.op !== "send") throw new Refused("invalid", { error: "这个中转不认识这种请求：更新中转" });
    const send = sendOf(call);
    await this.counted(hub, () => this.allowed(hub));
    const grant = await grantFor(hub, send.grant);
    if (!grant) return this.counted("", async () => { throw new Refused("gone"); });
    if (!(await markUsed(hub, nonce))) throw new Refused("replayed");
    const which = `${grant.id}:${send.id}`;
    let running = this.inflight.get(which);
    if (!running) {
      running = { hub, done: this.counted(hub, () => this.deliver(grant, send)) };
      this.inflight.set(which, running);
      void running.done.catch(() => {}).finally(() => this.inflight.delete(which));
    }
    return running.done;
  }

  private async counted<T>(hub: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof Refused && error.code !== "closed") await countOutcome(hub, error.code);
      throw error;
    }
  }

  /** 此刻肯替这台 Hub 发，用这一把密钥。 */
  private async allowed(hub: string): Promise<PushKey> {
    if (await isBanned(hub)) throw new Refused("banned");
    const key = await servingKey();
    if (typeof key === "string") throw new Refused(key);
    return key;
  }

  private async deliver(grant: GrantRow, send: Send): Promise<void> {
    const { hub } = grant;
    if (await wasUsed(grant.id, send.id)) return;
    if ([...this.inflight.values()].filter((one) => one.hub === hub).length > MAX_INFLIGHT_PER_HUB || this.inflight.size > MAX_INFLIGHT) throw new Refused("limited", { retryAfter: 5 });
    for (const [window, who] of [[this.byHub, hub], [this.byPhone, grant.token]] as const) {
      if (!window.take(who)) throw new Refused("limited", { retryAfter: window.retryAfter(who) });
    }
    const key = await this.allowed(hub);
    const { token, environment } = grant;
    const outcome = await this.apns.send(key, {
      token, environment, topic: PUSH_TOPIC, id: send.id, collapseId: send.collapseId, expiresAt: send.expiresAt, payload: apnsPayload(send.sealed),
    }, async () => {
      if (!(await grantFor(hub, grant.id))) return false;
      return this.allowed(hub).then((now) => now.updatedAt === key.updatedAt, () => false);
    });
    await noteKeyOutcome(key, { environment, topic: PUSH_TOPIC }, outcome);
    if (outcome.kind === "sent") {
      await markUsed(grant.id, send.id);
      await touchGrant(grant.id);
      return countOutcome(hub, "sent");
    }
    if (outcome.kind === "withheld") {
      if (!(await grantFor(hub, grant.id))) throw new Refused("gone");
      await this.allowed(hub);
      // 就换了一把密钥：照新的再来一次。
      throw new Refused("apple");
    }
    this.log(outcome.kind === "unreachable" ? `连不上苹果的推送服务器（${outcome.detail}）` : `苹果没有收（${outcome.status} ${outcome.reason}）`);
    const refusal = refusalOf(outcome);
    // 苹果说的是失效以前的事，手机后来又续过：只算这一条没发成，凭证留着。
    if (refusal === "gone" && !(await dropDeadGrant(grant, outcome.kind === "refused" ? outcome.timestamp : null))) throw new Refused("refused");
    throw new Refused(refusal);
  }
}
