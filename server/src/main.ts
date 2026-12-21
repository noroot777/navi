import { serve } from "@hono/node-server";
import { Hono } from "hono";
// 单例锁由 startup-lock.ts 在本模块（及它静态引到的、会开库的模块）加载之前拿好。
import { port, singletonLock } from "./startup-lock.js";
import { inspectPortCommand, inspectProcessSync, killPidsCommand, listenerPidsSync } from "./platform.js";
import { IS_PREVIEW_INSTANCE } from "./preview-instance.js";
import { DESKTOP_APP, LOCAL_ONLY, SINGLE_ONLY, SINGLE_ONLY_REFUSAL } from "./local-only.js";
import { listenHostname } from "./listen-host.js";
import { assemblyOf } from "./assembly.js";
import { recordListeningPort } from "./listening-port.js";
import { listenWindowPort } from "./window-port.js";
import { responseCompression } from "./response-compression.js";
import { webHashHeader } from "./web-build.js";
import { runtimeHandoverGate } from "./runtime-handover-gate.js";
import { runtimeAgentChannel } from "./runtime-agent-channels.js";
import { markRuntimeAdoption } from "./runtime-recovery.js";
import { INSTANCE_ID, instanceBinding } from "./instance-binding.js";
import { liveLockToken, previousResidualLockPublic, previousResidualRunId } from "./singleton.js";
import { runIdOfToken } from "./exit-ledger.js";
import { runtimeLogHttp } from "./runtime-log/http.js";
import { startRuntimeWatch } from "./runtime-log/watch.js";
import { logProcessError, logServerStart, logStartupFailure } from "./runtime-log/process-events.js";
import { mountSpa } from "./spa-serving.js";

let activeServer: ReturnType<typeof serve> | null = null;
let startupComplete = false;
let startupExitInProgress = false;

// Never let a stray async error (e.g. an SSE write to a disconnected client)
// take the whole server down once it is healthy. During startup, however, an
// unhandled error means the server never became usable and must be fatal.
process.on("unhandledRejection", (e) => {
  if (!startupComplete) exitAfterStartupFailure("unhandled rejection during startup", e);
  console.error("[navi] unhandledRejection:", e);
  logProcessError("rejection", e);
});
process.on("uncaughtException", (e) => {
  if (!startupComplete) exitAfterStartupFailure("uncaught exception during startup", e);
  console.error("[navi] uncaughtException:", e);
  logProcessError("uncaught", e);
});

function exitAfterStartupFailure(message: string, error?: unknown): never {
  if (!startupExitInProgress) {
    startupExitInProgress = true;
    console.error(`[navi] Refusing to start: ${message}`);
    if (error) console.error(error);
    logStartupFailure(message, error);

    // The scheduler starts only after listen succeeds. If starting it throws
    // after creating its interval, process.exit below still removes that timer.
    if (activeServer?.listening) {
      try {
        activeServer.close();
      } catch (closeError) {
        console.error("[navi] failed to close server during startup cleanup:", closeError);
      }
    }
    // release() verifies this process' PID + token before unlinking, so this
    // cannot remove a lock subsequently acquired by another server.
    singletonLock?.release();
  }
  process.exit(1);
}

function portConflictMessage(conflictingPort: number) {
  const pids = listenerPidsSync(conflictingPort);
  const lines = [`port ${conflictingPort} is already in use.`, `  Port: ${conflictingPort}`];
  for (const pid of pids) {
    const info = inspectProcessSync(pid);
    lines.push(`  Listener PID ${pid}: ${info?.command ?? "unknown command"}`);
  }
  if (pids.length === 0) lines.push("  Listener: PID could not be determined");
  // 探测跟监听者退出赛跑、或者探测命令本身不可用时,下面这条可复制的命令仍然有用。
  lines.push("Inspect the listener with:", `  ${inspectPortCommand(conflictingPort)}`);
  if (pids.length > 0) lines.push("Stop it, then retry:", `  ${killPidsCommand(pids)}`);
  return lines.join("\n");
}


// 监听地址写错了就在动库之前拒绝启动（listen-host.ts）。
const hostname = (() => {
  try { return listenHostname(); }
  catch (error) { return exitAfterStartupFailure("bad listen address", error); }
})();

const { assembly, assembled, authGate, setupToken } = await initializeServer().catch((e) =>
  exitAfterStartupFailure("server initialization failed", e),
);

// 两种装配都一样的只有建库、实例模式和身份闸；其余整套按装配来（assembly.ts）。
async function initializeServer() {
  const { ensureSchema } = await import("./db/index.js");
  await ensureSchema();
  markRuntimeAdoption();
  // 实例模式(自用 / 多人)要在任何路由被打之前读出来:同步派进程那条路只认
  // auth/multi-flag.ts 里的缓存镜像,而那个镜像由 instanceConfig() 负责刷新。
  const [modeModule, { authGate }, setupToken] = await Promise.all([
    import("./auth/mode.js"),
    import("./auth/middleware.js"),
    import("./auth/setup-token.js"),
  ]);
  let instance = await modeModule.instanceConfig();
  if (SINGLE_ONLY) {
    if (instance.mode === "multi") throw new Error(`${SINGLE_ONLY_REFUSAL}；这份数据已经是多人模式，不能以自用模式打开`);
    // 首启那一问的答案是开关已经给定的：直接落成自用，向导不出。
    if (instance.mode === "") {
      await modeModule.setInstanceMode("single", "");
      instance = await modeModule.instanceConfig();
    }
  }
  const assembly = assemblyOf(instance.mode, instance.workplace);
  if (instance.mode === "multi") {
    const { sweepExpiredSessions } = await import("./auth/store.js");
    await sweepExpiredSessions();
    if (assembly === "work") console.log(`[navi] 多人模式：根目录 ${instance.rootDir}`);
  }
  const assembled = assembly === "hub"
    ? await (await import("./boot-hub.js")).bootHub()
    : await (await import("./boot-work.js")).bootWork();
  return { assembly, assembled, authGate, setupToken };
}

const app = new Hono();
// 运行日志记「此刻在处理哪些请求」，要在任何一道闸之前挂上，被闸挡下的请求也算在内（runtime-log/http.ts）。
app.use("/api/*", runtimeLogHttp());
// 每个接口响应都带上本机此刻这份前端的指纹，排在各道闸外面，被拒的响应也带（web-build.ts）。
app.use("/api/*", webHashHeader());
// 最先一道：请求点名要的是另一份 navi（端口换过人）就什么都不执行，预览代理、静态页面一起
// （为什么非得在服务端做见 instance-binding.ts）。
app.use("*", instanceBinding());
app.use("*", async (context, next) => {
  if (!startupComplete && !runtimeAgentChannel(context.req.path)) {
    context.header("x-navi-undelivered", "runtime-handoff-v1");
    return context.json({ error: "服务正在初始化，请求未执行" }, 503);
  }
  return next();
});
app.use("*", runtimeHandoverGate());
// Linux 服务器版还没设置时，除了本机直连并带着设置令牌的请求一律拒（auth/setup-token.ts）。排在预览代理之前。
app.use("*", setupToken.setupGate());
assembled.beforeAuth(app);
// 预览代理之后挂压缩:被代理的开发服务器自己管编码,其余接口与页面资源一律经它(为什么、
// 哪些不压见 response-compression.ts)。
app.use("*", responseCompression());
// 其它路由统一经过身份闸；公开接口在 auth/middleware.ts 中列出。work 装配给它套上
// `guardMonitorHook`（boot-work.ts）。
app.use("*", assembled.wrapAuthGate(authGate()));
assembled.afterAuth(app);
app.route("/api", assembled.api);

// 没被上面任何一条 api 路由认领的 `/api/*`,到这里就停,不许落到下方的 SPA 兜底。
// 兜底那条是 `app.get("/*")`,它会把 index.html 当 200 回给一个 GET 接口——前端
// `parseBody` 拿到一坨 HTML 字符串,报错报在离现场十万八千里的地方。POST 则会撞上
// Hono 默认的 `404 Not Found`(纯文本、没有 `error` 字段),前端只能显示
// 「404 请求失败」,看不出是"路由不存在"还是"资源不存在"。
// 这两种都指向同一个真实成因:**服务端跑的代码比前端旧**——web/dist 是从磁盘现读的
// (重新 build 就生效),server 得重新 build 且重启进程才换代码,一旦只做了前者,新界面
// 就会去调一个老服务端没有的接口。所以这里直接把成因说出来。
app.all("/api/*", (c) =>
  c.json({
    error: `接口 ${c.req.method} ${new URL(c.req.url).pathname} 不存在。` +
      `多半是服务端跑的代码比前端旧:重新 npm run build 并重启 Navi 再试。`,
  }, 404));
assembled.pages(app);
mountSpa(app);

// Bind the port before starting the scheduler. A process that cannot accept
// HTTP callbacks must never be allowed to poll schedules or launch agents.
await listenWindowPort(app.fetch, assembled.upgrades);
activeServer = serve({ fetch: app.fetch, port, ...(hostname ? { hostname } : {}) }, async (info) => {
  // PORT=0 的测试/临时实例在绑定后才知道真实端口；接力清单读取这个动态值，才能把
  // 可回连地址带给对端，而不是把不可用的 0 端口写进任务历史。只写模块内状态，不能
  // 改 process.env.PORT：应用内终端和 agent 都会继承它，前端 dev server 会误抢 navi 端口。
  recordListeningPort(info.port);
  await assembled.afterListen({ port: info.port, fetch: app.fetch, fail: exitAfterStartupFailure });
  startupComplete = true;
  const residual = previousResidualLockPublic();
  const token = liveLockToken();
  logServerStart({
    instance: INSTANCE_ID, runId: token ? runIdOfToken(token) : null, port: info.port,
    desktop: DESKTOP_APP, localOnly: LOCAL_ONLY, preview: IS_PREVIEW_INSTANCE,
    previous: residual && { run: previousResidualRunId(), evidence: residual.evidence, silentMs: residual.silentMs,
      kind: residual.observedIntent?.kind, signal: residual.observedIntent?.signal },
  });
  startRuntimeWatch();
  await setupToken.announceSetupToken(info.port);
  console.log(`[navi] server on http://${hostname ?? "localhost"}:${info.port}${LOCAL_ONLY ? "（本机自用模式）" : ""}${assembly === "hub" ? "（Hub）" : ""}`);
});

assembled.upgrades(activeServer as import("node:http").Server);
activeServer.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    exitAfterStartupFailure(portConflictMessage(port));
  }
  exitAfterStartupFailure("server listen failed", err);
});
