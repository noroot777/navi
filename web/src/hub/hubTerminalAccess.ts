// 经 Hub 打开时，本机对 Hub 开没开「终端与常用命令」（docs/hub.md 6.4，默认关）。
//
// 页面要先知道这件事，不能等用了再看：常用命令那颗按钮每 15 秒读一次终端会话，开关关着时每一次都被本机拒、每一次都
// 记进本机的留账（hub-local/audit.ts 记被拒的请求），几个钟头就把机主要看的那几条冲没了。所以经 Hub 时先问一次
// （`GET /api/terminal-commands`，和终端同一组），没开就不挂终端和常用命令，状态栏那颗终端按钮换成一句提示。
//
// 什么时候再问：还不知道（本机不在线）时每分钟一次；关着时回到页面、每 5 分钟一次（机主可能刚在家里那台打开）；
// 事件流重连之后一次 —— 收紧开关时本机会换一条隧道会话，页面的事件流随之断开重连（hub-local/connector.ts）。
// 问的时候又来了一个信号（比如刚收紧、事件流刚重连）：在路上那次的答复作废，答完再问一次。
import { useEffect, useSyncExternalStore } from "react";
import { ApiError, request } from "../lib/apiClient.ts";
import { subscribeConnection } from "../lib/events.ts";

export type HubTerminalAccess = "unknown" | "open" | "closed";

/** 关着时那颗终端按钮上的话（原话在本机 route-policy.ts 的 TOGGLE_REFUSAL，这里只说去哪开）。 */
export const HUB_TERMINAL_CLOSED_TIP = "终端没对 Hub 开放：在你电脑上的 Navi 里打开 设置 → Hub →「终端与常用命令」";

const UNKNOWN_RETRY_MS = 60_000;
const CLOSED_RETRY_MS = 5 * 60_000;

let access: HubTerminalAccess = "unknown";
let asking = false;
/** 每来一个「该问了」的信号加一；问完时号变了，那次答复就作废、再问一次。 */
let wanted = 0;
let lastAsked = 0;
const listeners = new Set<() => void>();

const isHubDenied = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 403 && (error.body as { hubDenied?: unknown } | null)?.hubDenied === true;

async function probe(): Promise<HubTerminalAccess> {
  try {
    await request("/terminal-commands");
    return "open";
  } catch (error) {
    return isHubDenied(error) ? "closed" : "unknown";
  }
}

async function ask(): Promise<void> {
  wanted += 1;
  if (asking) return;
  asking = true;
  let next: HubTerminalAccess;
  try {
    for (;;) {
      const mine = wanted;
      lastAsked = Date.now();
      next = await probe();
      if (mine === wanted) break;
    }
  } finally {
    asking = false;
  }
  if (next === access) return;
  access = next;
  for (const listener of listeners) listener();
}

function watch(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 不是经 Hub 打开的恒为 "open"（本机直连，终端照原有的权限门走）。 */
export function useHubTerminalAccess(viaHub: boolean): HubTerminalAccess {
  const current = useSyncExternalStore(watch, () => access);
  useEffect(() => {
    if (!viaHub) return;
    void ask();
    let connected: boolean | null = null;
    const offConnection = subscribeConnection((next) => {
      if (connected === false && next) void ask();
      connected = next;
    });
    const timer = window.setInterval(() => {
      const wait = access === "unknown" ? UNKNOWN_RETRY_MS : access === "closed" ? CLOSED_RETRY_MS : Infinity;
      if (Date.now() - lastAsked >= wait) void ask();
    }, 15_000);
    const onVisible = () => {
      if (document.visibilityState === "visible" && access === "closed" && Date.now() - lastAsked > 30_000) void ask();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      offConnection();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [viaHub]);
  return viaHub ? current : "open";
}
