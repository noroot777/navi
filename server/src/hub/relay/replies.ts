// 中转不办时怎么答（docs/hub.md 17.6）。手机原样显示这一句；别的 Hub 只认 `code`，说法用它自己的（push/relay-client.ts）。
import type { RelayRefusal, RelayRefused } from "@navi/shared/push-relay";
import { verdictOf, type ApnsOutcome } from "../push/apns.js";

const REPLIES: Record<RelayRefusal, readonly [status: number, error: string]> = {
  closed: [503, "推送中转现在没有开"],
  banned: [403, "推送中转停用了这台 Hub"],
  limited: [429, "太频繁了，过一会儿再试"],
  gone: [410, "这份登记已经失效"],
  key: [503, "推送中转的密钥出了问题，要等它的管理员处理"],
  apple: [503, "推送中转暂时连不上苹果的服务器"],
  refused: [422, "苹果没有收"],
  clock: [400, "时间对不上：这台 Hub 服务器的时钟不准"],
  replayed: [409, "这个请求已经收过了"],
  invalid: [400, "请求不对"],
};

/** 说「不办」的那个答复，从哪一层都能抛出来。 */
export class Refused extends Error {
  constructor(readonly code: RelayRefusal, readonly options: { error?: string; retryAfter?: number } = {}) {
    super(options.error ?? REPLIES[code][1]);
  }

  get status(): number {
    return REPLIES[this.code][0];
  }

  get body(): RelayRefused {
    return { error: this.message, code: this.code, ...(this.options.retryAfter ? { retryAfter: this.options.retryAfter } : {}) };
  }
}

/** 苹果没收：是谁的事。 */
export function refusalOf(outcome: Exclude<ApnsOutcome, { kind: "sent" }>): RelayRefusal {
  if (outcome.kind === "unreachable") return "apple";
  if (outcome.kind === "withheld") return "gone";
  const verdict = verdictOf(outcome);
  if (verdict === "device_gone") return "gone";
  if (verdict === "key_rejected") return "key";
  if (verdict === "drop") return "refused";
  return outcome.status === 429 ? "limited" : "apple";
}
