// 本机主动问 Hub 的那几句（docs/hub.md 5.5、6.1）：绑定前预览、绑定、本机这头发起的解绑、把这份前端传上去。
//
// 都走 Hub 的公网地址，不走隧道：隧道上只有 Hub 能发请求（本机是 HTTP/2 服务端）。上传认的是管理员的个人密钥，
// 不是机器签名 —— 被人控制的本机不该能往 Hub 塞代码（5.5「为什么这样定」）。
import { hostname } from "node:os";
import {
  hubBindCanonical, hubUnbindCanonical,
  type HubBindPreview, type HubBindRequest, type HubBindResult, type HubUnbindRequest, type HubWebImportResult,
} from "@navi/shared/hub";
import { localIdentity, newNonce, signWithLocalKey } from "../handoff-identity.js";

const TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 120_000;

/** Hub 答了一个非 2xx：`status` 和 Hub 给的原因原文。 */
export class HubCallError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function call<T>(url: string, init: RequestInit & { timeoutMs?: number }): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS) });
  } catch (error) {
    const cause = (error as { cause?: NodeJS.ErrnoException }).cause;
    throw new HubCallError(`连不上 Hub（${cause?.code ?? (error as Error).name}）：${cause?.message ?? (error as Error).message}`, 0);
  }
  const text = await response.text();
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (!response.ok) {
    const reason = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string" ? (body as { error: string }).error : text.slice(0, 300);
    throw new HubCallError(reason || `Hub 回了 ${response.status}`, response.status);
  }
  return body as T;
}

const postJson = <T>(url: string, body: unknown): Promise<T> =>
  call<T>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export function previewBind(hubUrl: string, code: string): Promise<HubBindPreview> {
  return postJson<HubBindPreview>(`${hubUrl}/_hub/bind/preview`, { code });
}

/** 用机器身份签这个码（签的是用户填的那个地址的主机名，Hub 按它自己的公网主机名核）。 */
export function bindMachine(hubUrl: string, code: string): Promise<HubBindResult> {
  const ts = Date.now();
  const nonce = newNonce();
  const { publicKey } = localIdentity();
  const request: HubBindRequest = {
    code, publicKey, ts, nonce, machineName: hostname().slice(0, 120),
    signature: signWithLocalKey(hubBindCanonical({ hubHost: new URL(hubUrl).host, ts, nonce, code })),
  };
  return postJson<HubBindResult>(`${hubUrl}/_hub/bind`, request);
}

export async function unbindMachine(hubUrl: string): Promise<void> {
  const ts = Date.now();
  const nonce = newNonce();
  const { publicKey, fingerprint } = localIdentity();
  const request: HubUnbindRequest = {
    publicKey, ts, nonce, signature: signWithLocalKey(hubUnbindCanonical({ hubHost: new URL(hubUrl).host, ts, nonce, fingerprint })),
  };
  await postJson<unknown>(`${hubUrl}/_hub/unbind`, request);
}

/** 密钥只在这一次请求里用：不存、不写日志（5.5）。 */
export function uploadWebBundle(hubUrl: string, adminKey: string, bundle: Buffer): Promise<HubWebImportResult> {
  return call<HubWebImportResult>(`${hubUrl}/api/hub/web-builds`, {
    method: "POST",
    headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/gzip" },
    body: new Uint8Array(bundle),
    timeoutMs: UPLOAD_TIMEOUT_MS,
  });
}
