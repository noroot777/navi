// 服务真前端的工作区夹具：一份隔离库、两个项目（一条在办任务、一条归档任务）和一个执行器，挂完整的 /api。
// `--serve` 时另起 vite，打印 {pid, root, url} 给 web/scripts/run-server-fixture.mjs；不带参数时只起 API（PORT，缺省 4392）。
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markFixtureOnboarded } from "./fixture-onboarding.js";

const stage = mkdtempSync(join(tmpdir(), "navi-workspace-browser-"));
const primaryRepo = join(stage, "primary");
const archiveRepo = join(stage, "archive");
mkdirSync(primaryRepo, { recursive: true });
mkdirSync(archiveRepo, { recursive: true });
process.env.NAVI_DB = join(stage, "test.db");
process.env.NAVI_RUNS_DIR = join(stage, "runs");

const { db, ensureSchema, dbClient } = await import("../src/db/index.js");
const { agents, projects, tasks } = await import("../src/db/schema.js");
const { api } = await import("../src/routes.js");
const { setInstanceMode } = await import("../src/auth/mode.js");

await ensureSchema();
await setInstanceMode("single", stage);
await markFixtureOnboarded();

const timestamp = new Date().toISOString();
await db.insert(projects).values([
  { id: "workspace-primary", name: "账户中心", repoPath: primaryRepo, createdAt: timestamp },
  { id: "workspace-archive", name: "历史项目", repoPath: archiveRepo, createdAt: timestamp },
]);
await db.insert(agents).values({ id: "workspace-codex", name: "Codex · 工作区验证", type: "codex", model: "", extraArgs: "[]", createdAt: timestamp });
await db.insert(tasks).values([
  { id: "authactive01", projectId: "workspace-primary", title: "登录认证流程重构", body: "统一登录、会话与权限认证的实现说明。", status: "done", createdAt: timestamp, updatedAt: timestamp },
  { id: "autharchive1", projectId: "workspace-archive", title: "旧版登录认证兼容", body: "历史项目中的登录认证归档任务，保留迁移结论。", status: "done",
    archived: true, archivedAt: timestamp, createdAt: timestamp, updatedAt: timestamp },
]);

const app = new Hono();
app.route("/api", api);
const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: process.argv.includes("--serve") ? 0 : Number(process.env.PORT ?? 4392) });
if (!server.listening) await new Promise<void>((resolve) => server.once("listening", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("Workspace fixture did not expose a TCP port");

let web: import("vite").ViteDevServer | null = null;
if (process.argv.includes("--serve")) {
  const { createServer } = await import("vite");
  web = await createServer({
    root: join(process.cwd(), "web"),
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, proxy: { "/api": `http://127.0.0.1:${address.port}` } },
  });
  await web.listen();
  const webAddress = web.httpServer?.address();
  if (!webAddress || typeof webAddress === "string") throw new Error("Workspace web fixture did not expose a TCP port");
  console.log(JSON.stringify({ pid: process.pid, root: stage, url: `http://127.0.0.1:${webAddress.port}/?project=workspace-primary` }));
} else {
  console.log(`Workspace browser fixture: http://127.0.0.1:${address.port} · isolated database ${stage}`);
}

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await web?.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  dbClient.close();
  rmSync(stage, { recursive: true, force: true });
  if (process.connected) process.disconnect();
  process.exit(0);
};
process.on("SIGTERM", () => { void stop(); });
process.on("SIGINT", () => { void stop(); });
process.on("message", (message) => { if (message === "close-fixture") void stop(); });
