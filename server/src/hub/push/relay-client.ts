// Hub → 推送中转（docs/hub.md 17.6）。请求用这台的机器身份签，签名盖住中转的主机名、时刻、一次性数和正文；连接和本机问 Hub 是
// 同一份代码（outbound-request.ts）。这里只管一次请求的结果，重试多久、删不删登记在 dispatcher.ts。
import { createHash } from "node:crypto";
import { RELAY_HUB_PATH, relayHubCanonical, type RelayHubCall, type RelayHubRequest, type RelayRefusal } from "@navi/shared/push-relay";
import { localIdentity, newNonce, signWithLocalKey } from "../../handoff-identity.js";
import { HubNetError, hubNetFailure } from "../outbound.js";
import { OutboundWithheld, sendOnce, type OutboundGate } from "../outbound-request.js";

const TIMEOUT_MS = 20_000;
const MAX_REPLY_BYTES = 16 * 1024;

/** `alien`：那个地址答了，可说的不是中转的话。 */
type Refusal = RelayRefusal | "alien";

export type RelayOutcome =
  | { kind: "ok" }
  | { kind: "refused"; code: Refusal; retryAfterMs: number }
  | { kind: "unreachable"; detail: string }
  /** 连好了、要发出去的那一刻，`gate` 说不该发了。 */
  | { kind: "withheld" };

const REFUSALS = new Set<string>(["closed", "banned", "limited", "gone", "key", "apple", "refused", "clock", "replayed", "invalid"] satisfies RelayRefusal[]);

export async function callRelay(relay: string, call: RelayHubCall, options: { gate?: OutboundGate; timeoutMs?: number } = {}): Promise<RelayOutcome> {
  const { publicKey, fingerprint } = localIdentity();
  const payload = JSON.stringify(call);
  const [ts, nonce] = [Date.now(), newNonce()];
  const request: RelayHubRequest = {
    publicKey, ts, nonce, payload,
    signature: signWithLocalKey(relayHubCanonical({ relayHost: new URL(relay).hostname, ts, nonce, fingerprint, payloadHash: createHash("sha256").update(payload).digest("hex") })),
  };
  let reply: Awaited<ReturnType<typeof sendOnce>>;
  try {
    reply = await sendOnce(`${relay}${RELAY_HUB_PATH}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
      timeoutMs: TIMEOUT_MS, maxReplyBytes: MAX_REPLY_BYTES, ...options,
    });
  } catch (error) {
    if (error instanceof OutboundWithheld) return { kind: "withheld" };
    return { kind: "unreachable", detail: netDetail(error) };
  }
  if ("partial" in reply) return { kind: "unreachable", detail: "答复没收完" };
  let body: { ok?: unknown; code?: unknown; retryAfter?: unknown } | null = null;
  try { body = JSON.parse(reply.text); } catch { /* 不是中转的话 */ }
  if (reply.status === 200 && body?.ok === true) return { kind: "ok" };
  if (typeof body?.code === "string" && REFUSALS.has(body.code)) {
    const seconds = typeof body.retryAfter === "number" && body.retryAfter > 0 ? Math.min(body.retryAfter, 3_600) : 0;
    return { kind: "refused", code: body.code as RelayRefusal, retryAfterMs: seconds * 1000 };
  }
  // 中转前面的 nginx 说后面没起来。
  if (reply.status >= 502 && reply.status <= 504) return { kind: "unreachable", detail: `HTTP ${reply.status}` };
  return { kind: "refused", code: "alien", retryAfterMs: 0 };
}

function netDetail(error: unknown): string {
  const code = (error as { code?: string } | null)?.code ?? "未知错误";
  const kind = hubNetFailure(error);
  if (kind === "cert") return `它的证书没通过校验，${code}`;
  if (kind === "proxy") return `代理${error instanceof HubNetError && error.proxy ? ` ${error.proxy} ` : ""}不通，${code}`;
  return code;
}

/** 这几份凭证不要了：告诉中转一声，不等、不重试。 */
export function releaseGrants(rows: { relay: string | null; token: string }[]): void {
  for (const { relay, token } of rows) if (relay) void callRelay(relay, { op: "drop", grant: token }).catch(() => {});
}

type Verdict = "sent" | "device_gone" | "retry" | "drop" | "withheld";

export function relayVerdict(outcome: RelayOutcome): Verdict {
  if (outcome.kind === "ok") return "sent";
  if (outcome.kind === "unreachable") return "retry";
  if (outcome.kind === "withheld") return "withheld";
  if (outcome.code === "gone") return "device_gone";
  return outcome.code === "banned" || outcome.code === "refused" || outcome.code === "invalid" ? "drop" : "retry";
}

const REASONS: Record<Refusal, string> = {
  closed: "推送中转现在没有开",
  banned: "推送中转停用了这台 Hub",
  limited: "发得太勤了，推送中转暂时不收，过一会儿再试",
  gone: "这部手机的登记已经失效：在手机上打开一次 Navi",
  key: "推送中转的密钥出了问题，要等它的管理员处理",
  apple: "推送中转暂时连不上苹果的服务器",
  refused: "苹果没有收这一条",
  clock: "这台 Hub 服务器的时钟不准，推送中转不收",
  replayed: "推送中转说这个请求已经收过了，再试一次",
  invalid: "推送中转读不懂这台 Hub 的请求：更新 Hub",
  alien: "这个地址不是推送中转",
};

/** 没办成的原因，说给人听（设置页、测试通知）。 */
export function explainRelay(outcome: Exclude<RelayOutcome, { kind: "ok" }>): string {
  if (outcome.kind === "withheld") return "这部手机的登记或者通知的设置刚刚变了，再试一次";
  if (outcome.kind === "unreachable") return `暂时连不上推送中转（${outcome.detail}）`;
  return REASONS[outcome.code];
}
