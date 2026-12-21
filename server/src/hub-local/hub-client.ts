// 本机主动问 Hub 的那几句（docs/hub.md 5.5、6.1）：绑定前预览、绑定、本机这头发起的解绑、把这份前端传上去。
//
// 都走 Hub 的公网地址，不走隧道：隧道上只有 Hub 能发请求（本机是 HTTP/2 服务端）。上传认的是管理员的个人密钥，
// 不是机器签名 —— 被人控制的本机不该能往 Hub 塞代码（5.5「为什么这样定」）。
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import {
  hubBindCanonical, hubUnbindCanonical,
  type HubBindPreview, type HubBindRequest, type HubBindResult, type HubUnbindRequest, type HubWebImportResult,
} from "@navi/shared/hub";
import { localIdentity, newNonce, signWithLocalKey } from "../handoff-identity.js";

const TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 120_000;

/**
 * 没从 Hub 拿到能用的答复。`status`：Hub 的状态码，连不上是 0。`definite`：Hub 明确拒了（4xx），这件事肯定没发生；
 * 连不上、超时、5xx、正文读不完或读不懂都不算 —— 请求可能已经在 Hub 那边办成了，只是答复没回到本机（绑定要据此
 * 决定「撤回」还是「当它没发生」，routes.ts）。
 */
export class HubCallError extends Error {
  readonly definite: boolean;
  constructor(message: string, readonly status: number) {
    super(message);
    this.definite = status >= 400 && status < 500;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

async function call<T>(url: string, init: RequestInit & { timeoutMs?: number }, accept: (body: Record<string, unknown>) => boolean): Promise<T> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS) });
  } catch (error) {
    const cause = (error as { cause?: NodeJS.ErrnoException }).cause;
    throw new HubCallError(`连不上 Hub（${cause?.code ?? (error as Error).name}）：${cause?.message ?? (error as Error).message}`, 0);
  }
  try {
    text = await response.text();
  } catch (error) {
    // 答复头到了、正文半路断了（或超时）：Hub 那边可能已经办成，按「不知道」算。
    throw new HubCallError(`Hub 的答复没收完（${(error as Error).name}）：${(error as Error).message}`, response.ok ? 0 : response.status);
  }
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (!response.ok) {
    const reason = isObject(body) && typeof body.error === "string" ? body.error : text.slice(0, 300);
    throw new HubCallError(reason || `Hub 回了 ${response.status}`, response.status);
  }
  // 2xx 但形状不对（中间一层代理回了 HTML、正文是空的）：同样不知道 Hub 办没办成。
  if (!isObject(body) || !accept(body)) throw new HubCallError(`Hub 的答复读不懂（HTTP ${response.status}）：${text.slice(0, 200)}`, 0);
  return body as T;
}

const postJson = <T>(url: string, body: unknown, accept: (body: Record<string, unknown>) => boolean): Promise<T> =>
  call<T>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, accept);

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

/** 只撤 `bindingId` 那一条。Hub 答 404 = 那一条已经不在了（解过、被新绑的顶掉），调用方按「撤成了」算。 */
export async function unbindMachine(hubUrl: string, bindingId: string): Promise<void> {
  const ts = Date.now();
  const nonce = newNonce();
  const { publicKey, fingerprint } = localIdentity();
  const request: HubUnbindRequest = {
    publicKey, bindingId, ts, nonce,
    signature: signWithLocalKey(hubUnbindCanonical({ hubHost: new URL(hubUrl).host, ts, nonce, fingerprint, bindingId })),
  };
  await postJson<unknown>(`${hubUrl}/_hub/unbind`, request, () => true);
}

/** 密钥只在这一次请求里用：不存、不写日志（5.5）。 */
export function uploadWebBundle(hubUrl: string, adminKey: string, bundle: Buffer): Promise<HubWebImportResult> {
  return call<HubWebImportResult>(`${hubUrl}/api/hub/web-builds`, {
    method: "POST",
    headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/gzip" },
    body: new Uint8Array(bundle),
    timeoutMs: UPLOAD_TIMEOUT_MS,
  }, (body) => isObject(body.build) && typeof body.build.webHash === "string");
}
