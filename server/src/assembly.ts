// 这份 server 装哪一套（docs/hub.md 10.1）。
//
//  · work：现在的样子 —— 任务、会话、agent、哨兵、验收门禁、调度器、飞书全都在这台机器上。自用、
//    多人「在服务器上干活」、桌面版都是它。
//  · hub：多人「在各自电脑上干活」（`instanceMode=multi` + `workplace=local`）。这台只当入口：账号、
//    登录、页面；项目和任务的活在各人本机上干，这里一个任务都没有，所以恢复、哨兵、门禁、回顾、
//    调度器、飞书、CLI 探测这些整段不装，项目和任务的路由也不挂（以后走转发）。
//
// 分叉只在 main.ts 装配的那一处（boot-work.ts / boot-hub.ts），不往各模块里撒判断。
import type { Server } from "node:http";
import type { Hono, MiddlewareHandler } from "hono";
import type { InstanceMode } from "@navi/shared";
import { clearEnv, readEnv } from "@navi/shared/env-names";

export type Workplace = "server" | "local";
export type ServerAssembly = "work" | "hub";

// `workplace` 这个设置项由账号层任务（docs/hub.md 第 14 节第 4 条）加进 app_settings，连同
// `navi hub init` 和模式转换规则。在那之前没有任何正常路径能把实例设成 Hub，只有回归测试经这个
// 开关切过去验装配（test:server-assembly）。字段落地后它改成读 instanceConfig，这个开关随之删掉。
const testWorkplace = readEnv(process.env, "NAVI_TEST_WORKPLACE");
clearEnv(process.env, "NAVI_TEST_WORKPLACE");

export function workplaceOf(): Workplace {
  return testWorkplace === "local" ? "local" : "server";
}

export function assemblyOf(mode: InstanceMode | "", workplace: Workplace): ServerAssembly {
  return mode === "multi" && workplace === "local" ? "hub" : "work";
}

/**
 * 一套装配交给 main.ts 的东西。main.ts 只管两种装配都一样的那几道（实例绑定、启动闸、身份闸、
 * 压缩、页面兜底）和监听，其余按这里给的往上挂。
 */
export interface AssembledServer {
  /** 挂在 `/api` 下的全部路由。 */
  api: Hono;
  /** 身份闸本身由 main.ts 挂（只有一个注册点）；这里给它套上本装配要的外层。 */
  wrapAuthGate(gate: MiddlewareHandler): MiddlewareHandler;
  /** 身份闸之前（预览代理自己按凭证鉴权，得在它前面）。 */
  beforeAuth(app: Hono): void;
  /** 身份闸之后、`/api` 路由之前的那几道。 */
  afterAuth(app: Hono): void;
  /** `/api` 之外、页面兜底之前的路径。 */
  pages(app: Hono): void;
  /** WebSocket 升级（预览代理）。 */
  upgrades(server: Server): void;
  /** 端口听上之后才起的东西。`fail` 拒绝启动、不返回。 */
  afterListen(context: { port: number; fetch: Hono["fetch"]; fail: (message: string, error?: unknown) => never }): Promise<void>;
}
