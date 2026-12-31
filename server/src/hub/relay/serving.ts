// 「替别的 Hub 转发手机通知」开着没有（docs/hub.md 17.6）。缺省关，配好了密钥才开得了；每次用都现看，关掉、删了密钥当场生效。
import { relayHostOf } from "@navi/shared/push-relay";
import { instanceConfig } from "../../auth/mode.js";
import { IS_PREVIEW_INSTANCE } from "../../preview-instance.js";
import { readPushKey, type PushKey } from "../push/key.js";
import { readState, writeState } from "../push/store.js";

export class RelayServingError extends Error {}

export async function relayServingOn(): Promise<boolean> {
  return !IS_PREVIEW_INSTANCE && (await readState<{ on: boolean }>("relay_serving"))?.on === true && readPushKey().kind !== "missing";
}

export async function setRelayServing(on: boolean): Promise<void> {
  if (on && readPushKey().kind !== "ok") throw new RelayServingError("要先配好苹果推送密钥");
  if (on && !(await relayServingUrl())) throw new RelayServingError("这台 Hub 的公网地址是 IP，中转要用单独的子域名");
  await writeState("relay_serving", on ? { on } : null);
}

/** 对外的地址。 */
export async function relayServingUrl(): Promise<string | null> {
  const host = relayHostOf((await instanceConfig()).hubPublicUrl);
  return host && `https://${host}`;
}

/** 此刻拿哪一把密钥去发；密钥是同步读的，排在最后。 */
export async function servingKey(): Promise<PushKey | "closed" | "key"> {
  if (!(await relayServingOn())) return "closed";
  const read = readPushKey();
  return read.kind === "ok" ? read.key : read.kind === "broken" ? "key" : "closed";
}
