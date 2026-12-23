// test:hub-local-routes —— 本机对经 Hub 来的请求的路由分类（docs/hub.md 6.2）。
//
//   · 枚举 work 装配真挂的那一份 `/api`（work-api.ts）上注册的全部路由：每一条都在分类表里（hub-local/route-table.ts），
//     表里也没有已经不存在的路由。新加路由不归类就过不了这一条。
//   · 判定逐条钉住：转发的照常放；终端默认关、开了才放；另外三个开关关了就拒；经 Hub 不提供的拒；打开预览没带来预览域名答 409；
//     几条路由同时匹配时取最严的；没归类的拒；`/api` 之外只放 `GET /`。
//
// 只在进程里装路由、不起服务：临时数据根，库是新建的。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_HUB_LOCAL_PERMISSIONS } from "@navi/shared/hub";

const scratch = mkdtempSync(join(tmpdir(), "navi-hub-local-routes-"));
process.env.NAVI_DATA_DIR = scratch;
process.env.NAVI_DB = join(scratch, "navi.db");
process.env.NAVI_TEST_NO_MODEL_PROBE = "1";

let failures = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures++;
    console.error(`  ✗ ${name}\n    ${(error as Error).message.split("\n").join("\n    ")}`);
  }
}

try {
  const { ensureSchema } = await import("../src/db/index.js");
  await ensureSchema();
  const { workApi } = await import("../src/work-api.js");
  const { classifiedHubRoutes, hubRouteClassOf, hubVerdict } = await import("../src/hub-local/route-policy.js");
  const api = await workApi();
  const registered = new Set(api.routes.map((route) => `${route.method} /api${route.path === "/" ? "" : route.path}`));
  // 根上挂的那几条 `/api/*`（运行日志、指纹头、资源闸……和兜底的 404）不在 api 子应用里，枚举不到。
  const rootLevel = new Set(["ALL /api/*"]);

  await check(`work 装配注册的 ${registered.size} 条路由每一条都归了类`, () => {
    const missing = [...registered].filter((key) => {
      const at = key.indexOf(" ");
      return hubRouteClassOf(key.slice(0, at), key.slice(at + 1)) === null;
    });
    assert.deepEqual(missing, [], `这几条还没归类，去 hub-local/route-table.ts 挑一类写上：\n${missing.join("\n")}`);
  });

  await check("分类表里没有已经不存在的路由", () => {
    const stale = [...classifiedHubRoutes().keys()].filter((key) => !registered.has(key) && !rootLevel.has(key));
    assert.deepEqual(stale, [], `这几条已经没人注册了，从分类表里删掉：\n${stale.join("\n")}`);
  });

  await check("几条关键路由归在该归的类里", () => {
    const expect: Array<[string, string, string]> = [
      ["POST", "/api/projects/:projectId/terminal/sessions", "terminal"],
      ["POST", "/api/projects/:projectId/commands/:commandId/start", "terminal"],
      ["GET", "/api/terminal-commands", "terminal"],
      ["GET", "/api/fs/browse", "fsBrowse"],
      ["PATCH", "/api/agents/:id", "executors"],
      ["POST", "/api/llm-providers", "executors"],
      ["POST", "/api/tasks/:id/accept", "accept"],
      ["POST", "/api/projects/:id/git/push", "accept"],
      ["GET", "/api/hub/identity", "hubOnly"],
      ["POST", "/api/hub/status", "hubOnly"],
      ["POST", "/api/hub/connection", "never"],
      ["POST", "/api/hub/upload-web", "never"],
      ["POST", "/api/open-local", "never"],
      ["POST", "/api/tasks/:id/file/locate", "open"],
      ["GET", "/api/tasks/:id/file/raw", "open"],
      ["POST", "/api/tasks/:id/file/open", "never"],
      ["POST", "/api/tasks/:id/file/reveal", "never"],
      ["GET", "/api/tasks/:id/file/openers", "never"],
      ["POST", "/api/navi-mcp/host-setup", "never"],
      ["POST", "/api/handoff/import", "never"],
      ["POST", "/api/hooks/claude-monitor", "never"],
      ["GET", "/api/remote-access", "never"],
      ["GET", "/api/tasks", "open"],
      ["POST", "/api/tasks/:id/reply", "open"],
      ["GET", "/api/events", "open"],
      ["POST", "/api/uploads", "open"],
      ["GET", "/api/health", "open"],
    ];
    for (const [method, path, cls] of expect) assert.equal(hubRouteClassOf(method, path), cls, `${method} ${path}`);
  });

  const perms = { ...DEFAULT_HUB_LOCAL_PERMISSIONS };
  const verdict = (method: string, path: string, routes: Array<[string, string]>, permissions = perms) =>
    hubVerdict({ method, path, routes: routes.map(([m, p]) => ({ method: m, path: p })), permissions });
  const all: [string, string] = ["ALL", "/api/*"];

  await check("转发的照常放", () => {
    assert.deepEqual(verdict("GET", "/api/tasks", [all, ["GET", "/api/tasks"]]), { ok: true });
    assert.deepEqual(verdict("POST", "/api/tasks/x/reply", [all, ["ALL", "/api/tasks/:id"], ["POST", "/api/tasks/:id/reply"]]), { ok: true });
  });

  await check("终端默认关，打开开关才放", () => {
    const routes: Array<[string, string]> = [all, ["ALL", "/api/projects/:projectId/terminal/*"], ["POST", "/api/projects/:projectId/terminal/sessions"]];
    const off = verdict("POST", "/api/projects/p/terminal/sessions", routes);
    assert.equal(off.ok, false);
    assert.equal(!off.ok && off.status, 403);
    assert.match(!off.ok ? off.error : "", /终端/);
    assert.deepEqual(verdict("POST", "/api/projects/p/terminal/sessions", routes, { ...perms, terminal: true }), { ok: true });
  });

  await check("另外三个开关默认开，关了就拒", () => {
    for (const [key, method, path] of [["fsBrowse", "GET", "/api/fs/browse"], ["executors", "PATCH", "/api/agents/:id"], ["accept", "POST", "/api/tasks/:id/accept"]] as const) {
      assert.deepEqual(verdict(method, path, [all, [method, path]]), { ok: true }, `${key} 默认开`);
      const closed = verdict(method, path, [all, [method, path]], { ...perms, [key]: false });
      assert.equal(closed.ok, false, `${key} 关了就拒`);
    }
  });

  await check("经 Hub 不提供的拒；打开预览要 Hub 带来预览域名才放", () => {
    const open = verdict("POST", "/api/open-local", [all, ["POST", "/api/open-local"]]);
    assert.equal(!open.ok && open.status, 403);
    const preview = verdict("GET", "/api/tasks/t/preview/open/s", [all, ["GET", "/api/tasks/:id/preview/open/:serviceId"]]);
    assert.equal(!preview.ok && preview.status, 409);
    assert.match(!preview.ok ? preview.error : "", /预览域名/);
    const routes = [all, ["GET", "/api/tasks/:id/preview/open/:serviceId"]].map(([m, p]) => ({ method: m!, path: p! }));
    assert.deepEqual(hubVerdict({ method: "GET", path: "/api/tasks/t/preview/open/s", routes, permissions: perms, previewOrigin: "https://preview.example.com" }), { ok: true });
  });

  await check("几条同时匹配取最严的：中间件归在宽的一类，放不宽处理函数", () => {
    const routes: Array<[string, string]> = [all, ["ALL", "/api/tasks/:id"], ["POST", "/api/tasks/:id/handoff"]];
    assert.equal(verdict("POST", "/api/tasks/t/handoff", routes).ok, false);
  });

  await check("没归类的路由拒", () => {
    const unknown = verdict("POST", "/api/brand-new", [all, ["POST", "/api/brand-new"]], { terminal: true, fsBrowse: true, executors: true, accept: true });
    assert.equal(unknown.ok, false);
    assert.match(!unknown.ok ? unknown.error : "", /还没有归类/);
  });

  await check("/api 之外只放 GET /（Hub 借页面文档），其余本机页面不转", () => {
    assert.deepEqual(verdict("GET", "/", []), { ok: true });
    for (const [method, path] of [["POST", "/"], ["GET", "/mobile"], ["GET", "/review/x.mp4"], ["GET", "/preview/a/b/c"], ["GET", "/assets/x.js"]]) {
      assert.equal(verdict(method!, path!, []).ok, false, `${method} ${path}`);
    }
  });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exit(1);
}
console.log("\n全部通过");
process.exit(0);
