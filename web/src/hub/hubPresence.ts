// 经 Hub 打开的页面上，「我的本机此刻在不在线、两边各是什么版本」这一份（docs/hub.md 第 8 节、5.4）。
//
// 权威在 Hub 的 `/api/auth/state`（`hub` 段）：它由 Hub 自己答，本机掉线时照样问得到。什么时候去问：
//  · 一个经 Hub 转给本机的接口回了 503 `hubOffline`：当场按它改成不在线，再问一次拿准；
//  · 一个接口回了 409 `hubMachine`：这台刚被解绑，或者网址没说是哪一台（6.7），同样当场改、再问一次；
//  · 事件流断了：本机多半刚掉线，问一次；断着的这段每 5 秒问一次（Hub 标出离线要几秒）；
//  · 不在线的这段每 10 秒问一次，连回来就收起那句话；
//  · 事件流重连上了：问一次，本机可能刚换过版本；
//  · 本机此刻那份前端的指纹（经 Hub 转回来的本机响应头上带着）和 Hub 报的对不上：本机换了版而 Hub 还没收到它的新身份
//    （换版不一定断隧道，5.5；Hub 靠心跳更新），每 10 秒再问，直到对上 —— 按看到的指纹对账，不猜 Hub 几秒后会知道；
//  · 页面上有人要当前这一份（`refreshHubPresence`，账号页的「在线」）。
// 读走 coalescedReader：普通的「该问了」只排一次读完再读，在路上的答复照样采用；只有事件流断开/连回、Hub 说本机
// 不在线这几件让在路上的答复过时的事才作废它。读失败或超时也会消化掉排着的那次。
// 本机直连打开的页面上这里什么都不做（`setHubView` 认出不是经 Hub）。
import type { AuthState } from "@navi/shared";
import type { HubMachineErrorBody, HubOfflineBody, HubPresence } from "@navi/shared/hub";
import { isViaHub } from "../auth/authContext.ts";
import { NAVI_HEADERS } from "@navi/shared/http-headers";
import { observeResponses, request } from "../lib/apiClient.ts";
import { coalescedReader } from "../lib/coalescedReader.ts";
import { subscribeConnection } from "../lib/events.ts";
import { presenceAfterMachineError, presenceAfterOffline } from "./hubVersion.ts";

const OFFLINE_POLL_MS = 10_000;
const DISCONNECTED_POLL_MS = 5_000;
const CATCH_UP_POLL_MS = 10_000;
/** 一次读最多等这么久：比账号页 15 秒的刷新长，慢到错过一次刷新的答复照样采用（coalescedReader）。 */
const READ_TIMEOUT_MS = 45_000;

let viaHub = false;
let presence: HubPresence | null = null;
/** 事件流此刻连着没有；还没报过是 null。 */
let connected: boolean | null = null;
/** 本机此刻那份前端的指纹：经 Hub 转回来的本机响应头上的（Hub 自己答的接口不带）。 */
let servedHash: string | null = null;
let timer: number | null = null;
let stopConnection: (() => void) | null = null;
const listeners = new Set<() => void>();

const emit = () => { for (const listener of listeners) listener(); };

function adopt(next: HubPresence | null): void {
  presence = next;
  emit();
  schedule();
}

/** Hub 报的身份还没跟上本机此刻那份前端。 */
const behindLocal = (): boolean => !!presence?.online && !!presence.webHash && !!servedHash && presence.webHash !== servedHash;

/** 现在要不要隔一阵再问：不在线、事件流断着、或者 Hub 还没跟上本机换的版。 */
function schedule(): void {
  if (timer !== null) window.clearTimeout(timer);
  timer = null;
  if (!viaHub) return;
  const wait = presence && !presence.online ? OFFLINE_POLL_MS
    : connected === false ? DISCONNECTED_POLL_MS
    : behindLocal() ? CATCH_UP_POLL_MS
    : null;
  // 到点问一次，并且接着排下一次：读超时或失败都不会让轮询停下，条件不成立了（adopt 时重排）才停。
  if (wait !== null) timer = window.setTimeout(() => { ask(); schedule(); }, wait);
}

const reader = coalescedReader(
  () => request<AuthState>("/auth/state"),
  (state) => { if (viaHub && state.hub) adopt(state.hub); },
  { timeoutMs: READ_TIMEOUT_MS },
);

function ask(): void {
  if (viaHub) reader.reload();
}

/** 在路上的那次答复已经过时了（事件流断开或连回、Hub 说本机不在线）：作废它，再问。 */
function askAfresh(): void {
  if (!viaHub) return;
  reader.invalidate();
  reader.reload();
}

/** 要当前这一份（账号页挂着时定时叫）：经 Hub 打开时去 Hub 问一次，否则什么都不做。 */
export function refreshHubPresence(): void {
  ask();
}

/** 一个经 Hub 的接口回了 503 / 409：Hub 说本机不在线、或者对不上是哪一台，就先照它说的改，再问一次拿全。 */
function noteResponse(response: Response): void {
  if (!viaHub) return;
  const served = response.headers.get(NAVI_HEADERS.webHash)?.trim();
  if (served && served !== servedHash) {
    servedHash = served;
    if (behindLocal()) ask();
  }
  if (response.status !== 503 && response.status !== 409) return;
  void response.clone().json().then((body: Partial<HubOfflineBody & HubMachineErrorBody> | null) => {
    const next = response.status === 503 ? presenceAfterOffline(presence, body) : presenceAfterMachineError(presence, body);
    if (!next) return;
    adopt(next);
    askAfresh();
  }, () => {});
}

observeResponses(noteResponse);

/**
 * 身份状态到了（AuthGate）：认出是不是经 Hub 打开的，是就开始盯。没绑本机、或者没落到哪一台的时候页面是 Hub
 * 自己那几页，不开事件流（开了也只会被 Hub 拒掉）。
 */
export function setHubView(state: AuthState): void {
  viaHub = isViaHub(state) && !!state.user;
  const onMachine = viaHub && state.hub?.pick === "ok";
  if (onMachine && !stopConnection) {
    stopConnection = subscribeConnection((next) => {
      const dropped = connected === true && !next;
      const back = connected === false && next;
      connected = next;
      if (dropped || back) askAfresh();
      schedule();
    });
  } else if (!onMachine && stopConnection) {
    stopConnection();
    stopConnection = null;
    connected = null;
  }
  adopt(viaHub ? state.hub ?? null : null);
}

/** 这个页面是不是经 Hub 打开的（给不在 React 里的判断用，比如图片地址的过滤）。 */
export const pageViaHub = (): boolean => viaHub;

export const hubPresence = (): HubPresence | null => presence;

export function subscribeHubPresence(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
