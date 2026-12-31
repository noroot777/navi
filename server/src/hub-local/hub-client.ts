// 本机主动问 Hub 的那几句（docs/hub.md 5.5、6.1）：绑定前预览、绑定、本机这头发起的解绑、交通知、把这份前端传上去。
//
// 都走 Hub 的公网地址，不走隧道：隧道上只有 Hub 能发请求（本机是 HTTP/2 服务端）。上传认的是管理员的个人密钥，
// 不是机器签名 —— 被人控制的本机不该能往 Hub 塞代码（5.5「为什么这样定」）。连接（代理、系统证书、报错的分类）和拨隧道
// 是同一份（hub/outbound.ts）：绑定时连得上、隧道却连不上（或反过来）的那种半通不会出现。
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import { hostname } from "node:os";
import {
  hubBindCanonical, hubUnbindCanonical,
  type HubBindPreview, type HubBindRequest, type HubBindResult, type HubUnbindRequest, type HubUnbindResult, type HubWebImportResult,
} from "@navi/shared/hub";
import { HUB_NOTIFY_PATH, hubNotifyCanonical, type HubNotice, type HubNotifyPayload, type HubNotifyRequest, type HubNotifyResult } from "@navi/shared/hub-push";
import { localIdentity, newNonce, signWithLocalKey } from "../handoff-identity.js";
import { describeHubNetError, hubConnection, HubNetError } from "../hub/outbound.js";

const TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 120_000;

/**
 * 没从 Hub 拿到能用的答复。`status`：回来的状态码，连不上、正文读不完或读不懂是 0。状态码不说明 Hub 办没办成：
 * 4xx 也可能是中间一层代理回的，请求照样可能已经到了 Hub。所以凡是要改 Hub 上状态的请求（绑定），失败一律按
 * 「不知道」处理、去撤回（routes.ts）；状态码和 Hub 的原话只用来告诉用户出了什么事。
 */
export class HubCallError extends Error {
  /** `body`：Hub 答的是 JSON 对象时的原样。 */
  constructor(message: string, readonly status: number, readonly body: Record<string, unknown> | null = null) {
    super(message);
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** 连接已经建好、正文还一个字没发的时候问一句：false 就断开，什么都不发（抛 HubCallWithheld）。 */
type Gate = () => Promise<boolean>;
export class HubCallWithheld extends Error {}

type CallInit = { method: string; headers: Record<string, string>; body: string | Uint8Array; timeoutMs?: number; gate?: Gate };

/** 发一次请求、收完正文。连不上回 HubNetError；答复头到了、正文半路断了回 `{ status, partial }`。 */
function send(url: string, init: CallInit): Promise<{ status: number; text: string } | { status: number; partial: Error }> {
  const target = new URL(url);
  const timeoutMs = init.timeoutMs ?? TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: target.hostname,
      createConnection: hubConnection(url, { timeoutMs }),
      method: init.method,
      path: `${target.pathname}${target.search}`,
      headers: { host: target.host, "content-length": String(Buffer.byteLength(init.body)), ...init.headers },
    });
    const deadline = setTimeout(() => req.destroy(new HubNetError(`${timeoutMs / 1000} 秒没等到 Hub 的答复`, "ETIMEDOUT", null, "hub")), timeoutMs);
    let answered = false;
    req.on("response", (res) => {
      answered = true;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        clearTimeout(deadline);
        resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") });
      });
      res.on("error", (error) => {
        clearTimeout(deadline);
        resolve({ status: res.statusCode ?? 0, partial: error });
      });
      res.on("aborted", () => {
        clearTimeout(deadline);
        resolve({ status: res.statusCode ?? 0, partial: new Error("答复被中途掐断") });
      });
    });
    req.on("error", (error) => {
      clearTimeout(deadline);
      if (answered) return;
      reject(error);
    });
    if (!init.gate) return void req.end(init.body);
    const { gate } = init;
    // 有了 socket 就是连好了（hubConnection 连上、握完手才给）。头和正文都在 end 那一下才出去。
    req.once("socket", () => {
      gate().then((wanted) => {
        if (req.destroyed) return;
        if (wanted) req.end(init.body);
        else req.destroy(new HubCallWithheld("要发的时候已经不该发了"));
      }).catch((error: Error) => req.destroy(error));
    });
  });
}

async function call<T>(url: string, init: CallInit, accept: (body: Record<string, unknown>) => boolean): Promise<T> {
  let reply: Awaited<ReturnType<typeof send>>;
  try {
    reply = await send(url, init);
  } catch (error) {
    if (error instanceof HubCallWithheld) throw error;
    throw new HubCallError(describeHubNetError(error), 0);
  }
  const ok = reply.status >= 200 && reply.status < 300;
  if ("partial" in reply) {
    // 答复头到了、正文半路断了（或超时）：Hub 那边可能已经办成，按「不知道」算。
    throw new HubCallError(`Hub 的答复没收完：${reply.partial.message}`, ok ? 0 : reply.status);
  }
  const { status, text } = reply;
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (!ok) {
    const reason = isObject(body) && typeof body.error === "string" ? body.error : text.slice(0, 300);
    throw new HubCallError(reason || `Hub 回了 ${status}`, status, isObject(body) ? body : null);
  }
  // 2xx 但形状不对（中间一层代理回了 HTML、正文是空的）：同样不知道 Hub 办没办成。
  if (!isObject(body) || !accept(body)) throw new HubCallError(`Hub 的答复读不懂（HTTP ${status}）：${text.slice(0, 200)}`, 0);
  return body as T;
}

const postJson = <T>(url: string, body: unknown, accept: (body: Record<string, unknown>) => boolean, gate?: Gate): Promise<T> =>
  call<T>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), gate }, accept);

const isStringArray = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === "string");

export function previewBind(hubUrl: string, code: string): Promise<HubBindPreview> {
  return postJson<HubBindPreview>(`${hubUrl}/_hub/bind/preview`, { code }, (body) =>
    typeof body.publicUrl === "string" && isObject(body.account) && typeof body.account.name === "string" && isStringArray(body.admins));
}

/** 本机给这次绑定起的号（shared/src/hub.ts `HubBindRequest.bindingId`）。 */
export const newBindingId = (): string => randomBytes(18).toString("base64url");

/**
 * 用机器身份签这个码（签的是用户填的那个地址的主机名，Hub 按它自己的公网主机名核）。`bindingId` 是本机出发前定的
 * 号：答复丢了也知道要撤回的是哪一条。
 */
export function bindMachine(hubUrl: string, code: string, bindingId: string): Promise<HubBindResult> {
  const ts = Date.now();
  const nonce = newNonce();
  const { publicKey } = localIdentity();
  const request: HubBindRequest = {
    code, publicKey, ts, nonce, machineName: hostname().slice(0, 120), bindingId,
    signature: signWithLocalKey(hubBindCanonical({ hubHost: new URL(hubUrl).host, ts, nonce, code })),
  };
  return postJson<HubBindResult>(`${hubUrl}/_hub/bind`, request, (body) =>
    body.bindingId === bindingId && isObject(body.user) && typeof body.user.id === "string" && typeof body.user.name === "string");
}

/**
 * 撤回 `bindingId` 那一条。只有 Hub 答了 `{ ok: true }` 才算撤成（Hub 在那一刻记下了墓碑，这一号之后不会再生效，
 * shared/src/hub.ts `HubUnbindRequest`）；别的一律抛错，调用方留着这一笔重试。
 */
export async function unbindMachine(hubUrl: string, bindingId: string): Promise<void> {
  const ts = Date.now();
  const nonce = newNonce();
  const { publicKey, fingerprint } = localIdentity();
  const request: HubUnbindRequest = {
    publicKey, bindingId, ts, nonce,
    signature: signWithLocalKey(hubUnbindCanonical({ hubHost: new URL(hubUrl).host, ts, nonce, fingerprint, bindingId })),
  };
  await postJson<HubUnbindResult>(`${hubUrl}/_hub/unbind`, request, (body) => body.ok === true);
}

/**
 * 把要弹的通知交给 Hub（docs/hub.md 17.1），由它发给手机。`notices` 为空 = 先问一句要不要送。报错里不会带上通知内容：Hub 的
 * 答复里没有，请求正文也不进报错。`gate`：连好了、要发出去的那一刻还该不该发。
 */
export function notifyHub(hubUrl: string, bindingId: string | null, notices: HubNotice[], gate: Gate): Promise<HubNotifyResult> {
  const ts = Date.now();
  const nonce = newNonce();
  const { publicKey, fingerprint } = localIdentity();
  const payload = JSON.stringify({ notices } satisfies HubNotifyPayload);
  const payloadHash = createHash("sha256").update(payload).digest("hex");
  const request: HubNotifyRequest = {
    publicKey, bindingId, ts, nonce, payload,
    signature: signWithLocalKey(hubNotifyCanonical({ hubHost: new URL(hubUrl).host, ts, nonce, fingerprint, bindingId, payloadHash })),
  };
  return postJson<HubNotifyResult>(`${hubUrl}${HUB_NOTIFY_PATH}`, request, (body) => body.ok === true && typeof body.wanted === "boolean", gate);
}

/** 密钥只在这一次请求里用：不存、不写日志（5.5）。 */
export function uploadWebBundle(hubUrl: string, adminKey: string, bundle: Buffer): Promise<HubWebImportResult> {
  return call<HubWebImportResult>(`${hubUrl}/api/hub/web-builds`, {
    method: "POST",
    headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/gzip" },
    body: bundle,
    timeoutMs: UPLOAD_TIMEOUT_MS,
  }, (body) => isObject(body.build) && typeof body.build.webHash === "string");
}
