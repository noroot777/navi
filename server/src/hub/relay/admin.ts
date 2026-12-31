// 管理员管推送中转（docs/hub.md 17.2、17.6）：自己的通知经哪个中转发，替不替别的 Hub 转发，转发了多少、停用谁。
import type { Hono } from "hono";
import type { PushRelayView } from "@navi/shared/push-relay";
import { jsonBody } from "../push/json-body.js";
import { currentRoute, relayInUse, RelaySettingError, relayTrouble, setRelay } from "../push/route.js";
import { requireAdmin } from "../web-routes.js";
import { relayServingOn, RelayServingError, relayServingUrl, setRelayServing } from "./serving.js";
import { relayTotals, relayUsage, setBanned } from "./store.js";

async function relayView(): Promise<PushRelayView> {
  const [{ url, isDefault, enabled }, route] = [await relayInUse(), await currentRoute()];
  return {
    url, isDefault, enabled, problem: route.kind === "relay" ? await relayTrouble(route.url) : null,
    serving: { on: await relayServingOn(), url: await relayServingUrl(), ...await relayTotals() },
  };
}

export function mountRelayAdminRoutes(api: Hono): void {
  api.get("/hub/push/relay", async (c) => requireAdmin(c) ?? c.json(await relayView()));

  api.patch("/hub/push/relay", async (c) => {
    const refused = requireAdmin(c);
    if (refused) return refused;
    const { enabled, url } = await jsonBody(c);
    if ((enabled !== undefined && typeof enabled !== "boolean") || (url !== undefined && typeof url !== "string") || (enabled ?? url) === undefined) {
      return c.json({ error: "要给 enabled（用不用中转）或 url（空串 = 用缺省的）" }, 400);
    }
    try {
      await setRelay({ ...(enabled === undefined ? {} : { enabled }), ...(url === undefined ? {} : { url }) });
    } catch (error) {
      if (error instanceof RelaySettingError) return c.json({ error: error.message }, 400);
      throw error;
    }
    return c.json(await relayView());
  });

  api.put("/hub/push/relay/serving", async (c) => {
    const refused = requireAdmin(c);
    if (refused) return refused;
    const { on } = await jsonBody(c);
    if (typeof on !== "boolean") return c.json({ error: "要给 on（true 或 false）" }, 400);
    try {
      await setRelayServing(on);
    } catch (error) {
      if (error instanceof RelayServingError) return c.json({ error: error.message }, 409);
      throw error;
    }
    return c.json(await relayView());
  });

  api.get("/hub/push/relay/usage", async (c) => requireAdmin(c) ?? c.json(await relayUsage()));

  api.put("/hub/push/relay/hubs/:fingerprint", async (c) => {
    const refused = requireAdmin(c);
    if (refused) return refused;
    const fingerprint = c.req.param("fingerprint");
    const { banned } = await jsonBody(c);
    if (!/^[0-9a-f]{64}$/.test(fingerprint) || typeof banned !== "boolean") return c.json({ error: "要给 banned（true 或 false）" }, 400);
    await setBanned(fingerprint, banned);
    return c.json(await relayUsage());
  });
}
