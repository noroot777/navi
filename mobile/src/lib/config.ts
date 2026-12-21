// Backend base URL — the one piece of config the user sets. Persisted in
// AsyncStorage and cached in-module so the api/sse layers can read it
// synchronously after `loadBaseURL()` has run once at boot.
import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { readStoredKey, STORED_KEYS } from "./storedKeys";
import { isConnectionKind, type ConnectionKind } from "./connection";
import { nextEpoch } from "./freshness";

const KEY = STORED_KEYS.baseURL.current;
const TOKEN_KEY = STORED_KEYS.apiKey.current;
let cached: string | null = null;
// 多人模式下每个请求都要带 `Authorization: Bearer <key>`(§三)。手机上没有 cookie
// 那条路 —— 它也不该有:cookie 会跟着 WebView 到处跑,而这把 key 只归这个 app。
// 与 baseURL 同样在 boot 时读一次进内存,好让 api 层同步取用。
let cachedKey: string | null = null;
// 直连本机还是经 Hub。请求本身不看它（两种发出去一样）：经 Hub 的差别都由 Hub 的应答自己带出来（connection.ts），
// 这里只记住上次选的是哪种，给设置页用。
let cachedConnection: ConnectionKind = "direct";

const normalize = (url: string) => url.trim().replace(/\/+$/, "");

export function getBaseURL(): string | null {
  return cached;
}

/** 自用模式的 navi 不需要它,留空即可 —— 服务端那边根本不看这个头。 */
export function getApiKey(): string | null {
  return cachedKey;
}

export function getConnection(): ConnectionKind {
  return cachedConnection;
}

export async function loadConnection(): Promise<ConnectionKind> {
  const stored = await readStoredKey(AsyncStorage, STORED_KEYS.connection);
  cachedConnection = isConnectionKind(stored) ? stored : "direct";
  return cachedConnection;
}

export async function loadBaseURL(): Promise<string | null> {
  cached = await readStoredKey(AsyncStorage, STORED_KEYS.baseURL);
  // On web (the desktop preview, served from the navi itself) default to the
  // serving origin so the preview talks to that same backend with zero setup.
  // Native is left untouched — a phone can't assume the server's origin.
  if (!cached && Platform.OS === "web" && typeof window !== "undefined" && window.location?.origin) {
    cached = normalize(window.location.origin);
  }
  return cached;
}

export async function loadApiKey(): Promise<string | null> {
  cachedKey = await readStoredKey(AsyncStorage, STORED_KEYS.apiKey);
  return cachedKey;
}

/**
 * 换一个连接：地址、key、连法三样一起换，只有这一个写口。内存里的三样同步换掉并开新的一代（freshness.ts），
 * 之后才落盘 —— 落盘要等，等的这一会儿里上一代的应答回来也写不进当前状态。
 */
export async function switchConnection(next: { baseURL: string; apiKey: string; kind: ConnectionKind }): Promise<void> {
  const url = normalize(next.baseURL);
  const key = next.apiKey.trim();
  cached = url;
  cachedKey = key || null;
  cachedConnection = next.kind;
  nextEpoch();
  await Promise.all([
    AsyncStorage.setItem(KEY, url),
    key ? AsyncStorage.setItem(TOKEN_KEY, key) : AsyncStorage.removeItem(TOKEN_KEY),
    AsyncStorage.setItem(STORED_KEYS.connection.current, next.kind),
  ]);
}
