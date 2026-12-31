// 手机通知那张卡（HubPushCard.tsx）读的几份东西。
import type { PushDeviceView, PushKeyView } from "@navi/shared/hub-push";
import type { PushRelayView } from "@navi/shared/push-relay";
import { ApiError } from "../lib/apiClient.ts";
import { hubAccountApi } from "./hubApi.ts";

export const said = (reason: unknown, fallback: string): string => reason instanceof Error ? reason.message : fallback;

/** `relay` 为 null：老 Hub，只认自己配的密钥。 */
export type HubPushSetup = { key: PushKeyView; relay: PushRelayView | null; devices: PushDeviceView[] };

export async function readHubPush(): Promise<HubPushSetup> {
  const [key, { devices }, relay] = await Promise.all([
    hubAccountApi.pushKey(),
    hubAccountApi.push(),
    hubAccountApi.pushRelay().catch((reason: unknown) => {
      if (reason instanceof ApiError && reason.status === 404) return null;
      throw reason;
    }),
  ]);
  return { key, relay, devices };
}
