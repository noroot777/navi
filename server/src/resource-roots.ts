// 这台实例真实的资源目录（上传附件、验证证据）。前端凭它把消息里的磁盘路径认成附件/证据、换成取图接口
// （web/src/lib/resourceRoots.ts）。
//
// 直接打开时随身份状态一起答（auth/routes.ts）。经 Hub 打开时身份状态是 Hub 答的，而附件在本机上，Hub 说不出
// 这几个目录：前端转而问这条接口，它照常转给本机。
import type { Hono } from "hono";
import type { ResourceRoots } from "@navi/shared";
import { RUNS_DIR, RUNS_FALLBACK_DIR, UPLOADS_DIR } from "./paths.js";

export const RESOURCE_ROOTS: ResourceRoots = {
  uploads: UPLOADS_DIR,
  runs: RUNS_FALLBACK_DIR ? [RUNS_DIR, RUNS_FALLBACK_DIR] : [RUNS_DIR],
};

export function mountResourceRootRoutes(api: Hono): void {
  api.get("/resource-roots", (c) => c.json(RESOURCE_ROOTS));
}
