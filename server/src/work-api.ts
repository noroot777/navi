// work 装配的那一份 `/api`：routes.ts 里挂好的全部，加上几组得在别的模块装好后才挂的（原来写在 boot-work.ts 里）。
// 抽出来是为了让 `test:hub-local-routes` 枚举的就是服务真挂的这一份：本机对经 Hub 来的请求逐条分类
// （hub-local/route-table.ts），漏挂一组路由的枚举等于没枚举。
import type { Hono } from "hono";

export async function workApi(): Promise<Hono> {
  const [routesModule, stageModule, acceptanceRoutesModule, reviewModule, verifyOverrideModule, previewAccessModule] = await Promise.all([
    import("./routes.js"),
    import("./task-stage.js"),
    import("./task-accept-routes.js"),
    import("./review.js"),
    import("./verify-override.js"),
    import("./preview-access.js"),
  ]);
  const api = routesModule.api;
  stageModule.mountTaskStageRoutes(api);
  acceptanceRoutesModule.mountTaskAcceptanceRoutes(api);
  reviewModule.mountReviewRoutes(api);
  // 人工替一站「自动验证」签字放行（验证器不认账时唯一的出路）。
  verifyOverrideModule.mountVerifyOverrideRoutes(api);
  previewAccessModule.mountPreviewOpenRoutes(api);
  return api;
}
