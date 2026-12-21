// 经 Hub 打开的页面上，「我的本机此刻在不在线、两边各是什么版本」这一份（docs/hub.md 第 8 节、5.4）。
//
// 权威在 Hub 的 `/api/auth/state`（`hub` 段）：它由 Hub 自己答，本机掉线时照样问得到。什么时候去问：
//  · 一个经 Hub 转给本机的接口回了 503 `hubOffline`：当场按它改成不在线，再问一次拿准；
//  · 事件流断了：本机多半刚掉线，问一次；断着的这段每 5 秒问一次（Hub 标出离线要几秒）；
//  · 不在线的这段每 10 秒问一次，连回来就收起那句话。
// 本机直连打开的页面上这里什么都不做（`setHubView` 认出不是经 Hub）。
import type { AuthState } from "@navi/shared";
import type { HubOfflineBody, HubPresence } from "@navi/shared/hub";
import { isViaHub } from "../auth/authContext.ts";
import { observeResponses, request } from "../lib/apiClient.ts";
import { subscribeConnection } from "../lib/events.ts";
import { presenceAfterOffline } from "./hubVersion.ts";

const OFFLINE_POLL_MS = 10_000;
const DISCONNECTED_POLL_MS = 5_000;

let viaHub = false;
let presence: HubPresence | null = null;
/** 事件流此刻连着没有；还没报过是 null。 */
let connected: boolean | null = null;
let asking = false;
let timer: number | null = null;
let stopConnection: (() => void) | null = null;
const listeners = new Set<() => void>();

const emit = () => { for (const listener of listeners) listener(); };

function adopt(next: HubPresence | null): void {
  presence = next;
  emit();
  schedule();
}

/** 现在要不要隔一阵再问：不在线、或者事件流断着。 */
function schedule(): void {
  if (timer !== null) window.clearTimeout(timer);
  timer = null;
  if (!viaHub) return;
  const wait = presence && !presence.online ? OFFLINE_POLL_MS : connected === false ? DISCONNECTED_POLL_MS : null;
  if (wait !== null) timer = window.setTimeout(() => void ask(), wait);
}

async function ask(): Promise<void> {
  if (!viaHub || asking) return;
  asking = true;
  try {
    const state = await request<AuthState>("/auth/state");
    if (viaHub && state.hub) adopt(state.hub);
  } catch {
    schedule(); // Hub 自己也连不上：页面别的地方会报，这里接着隔一阵再问。
  } finally {
    asking = false;
  }
}

/** 一个经 Hub 的接口回了 503：Hub 说本机不在线，就先照它说的改，再问一次拿全。 */
function noteResponse(response: Response): void {
  if (!viaHub || response.status !== 503) return;
  void response.clone().json().then((body: Partial<HubOfflineBody> | null) => {
    const next = presenceAfterOffline(presence, body);
    if (!next) return;
    adopt(next);
    void ask();
  }, () => {});
}

observeResponses(noteResponse);

/**
 * 身份状态到了（AuthGate）：认出是不是经 Hub 打开的，是就开始盯。没绑本机的时候页面是 Hub 自己那几页，
 * 不开事件流（开了也只会被 Hub 回 503）。
 */
export function setHubView(state: AuthState): void {
  viaHub = isViaHub(state) && !!state.user;
  if (viaHub && state.hub?.bound && !stopConnection) {
    stopConnection = subscribeConnection((next) => {
      const dropped = connected === true && !next;
      const back = connected === false && next;
      connected = next;
      if (dropped || (back && presence && !presence.online)) void ask();
      schedule();
    });
  } else if (!(viaHub && state.hub?.bound) && stopConnection) {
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
