// hub 装配（assembly.ts）：这台只当入口 —— 账号、登录、页面、本机绑定。项目和任务在各人本机上，这里一个
// 任务都没有，所以 boot-work.ts 那一整套（恢复、哨兵、验收门禁、回顾、调度器、飞书、CLI 探测、技能预热）
// 一样都不装，项目和任务的路由也不挂。转发由后面的任务加（docs/hub.md 第 14 节第 5 条）。
import { Hono } from "hono";
import type { AssembledServer } from "./assembly.js";
import { mountCoreRoutes } from "./routes-core.js";
import { revokeTunnelsOf } from "./hub/bindings.js";
import { mountHubMachineRoutes, mountHubRoutes } from "./hub/routes.js";

export async function bootHub(): Promise<AssembledServer> {
  const api = new Hono();
  // 停用账号：他那台本机的隧道当场断开（这里没有他的任务和日程可停）。
  mountCoreRoutes(api, { onSuspend: async (userId) => { await revokeTunnelsOf(userId); return {}; } });
  mountHubRoutes(api);
  console.log("[navi] Hub：这台只当入口，项目和任务在各人自己的电脑上");
  return {
    api,
    wrapAuthGate: (gate) => gate,
    beforeAuth() {},
    afterAuth() {},
    pages: mountHubMachineRoutes,
    upgrades() {},
    async afterListen() {},
  };
}
