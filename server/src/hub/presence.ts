// `GET /api/auth/state` 在 Hub 上给登录用户多带的「请求指明的那台本机在不在线」（hub-routes.md）。
//
// 账号路由两种装配都挂，隧道只有 Hub 装配有：这里只放一个口子，Hub 装配起来时把隧道那一层接上
// （boot-hub.ts），work 装配从不接，答的就是 undefined —— 账号路由不用知道有没有隧道。
import type { HubPresence } from "@navi/shared/hub";

/** `machineId`：请求里带的机器编号，没带是 null（shared/src/hub.ts `readHubMachine`）。 */
type Provider = (userId: string, machineId: string | null) => Promise<HubPresence>;

let provider: Provider | null = null;

export function setHubPresenceProvider(next: Provider): void {
  provider = next;
}

export async function hubPresenceOf(userId: string, machineId: string | null): Promise<HubPresence | undefined> {
  return provider ? provider(userId, machineId) : undefined;
}
