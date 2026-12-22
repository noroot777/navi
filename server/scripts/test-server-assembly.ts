// server 按装配起（docs/hub.md 10.1、10.2；assembly.ts、boot-work.ts、boot-hub.ts、listen-host.ts、cli.ts）。
//
// 起几份真服务（临时 HOME / 数据根、随机端口），挂上 server-assembly-hook.mjs 记下每份加载过哪些模块：
//   · 没有 node-pty：服务照常起来，开终端回 503 并说清是缺终端组件；
//   · NAVI_LISTEN_HOST=127.0.0.1：本机连得上，从外网卡的地址连不上；不设时外网卡连得上；写成盖不住
//     127.0.0.1 的地址（::1、localhost、主机名）拒绝启动 —— Navi 回连自己一律走 127.0.0.1；
//   · 自用、多人默认都是 work 装配（恢复、调度器、项目和任务路由都在）；
//   · Hub 装配（`navi hub init` 定成多人 + workplace=local）：boot-work 那一整套和项目、任务、终端路由的模块一个都没加载
//     —— 没加载就一定没启动；health 照答；node-pty 碰都没碰；/api 路由表里只有账号那一层（项目成员、
//     项目邀请这类混在账号模块里的项目能力也不在），管理员拿着密钥去打项目接口一律 404；
//   · `navi` 命令行入口：serve 起的就是同一个服务，hub 子命令组在、不认识的命令退出码 2。
//
// 跑法：npm -w server run test:server-assembly
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { createRequire } from "node:module";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href;
const hook = pathToFileURL(fileURLToPath(new URL("./server-assembly-hook.mjs", import.meta.url))).href;
const serverRoot = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "navi-server-assembly-"));
const home = join(root, "home");
const data = join(root, "data");
const project = join(root, "project");
for (const dir of [home, data, project]) mkdirSync(dir, { recursive: true });
const dbFile = join(data, "navi.db");

const freePort = () => new Promise<number>((resolve) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});

// 一张非回环的 IPv4 网卡：「外网卡连不上」要有一个外网卡地址可连。没有就没法验，直接失败而不是跳过。
const lan = Object.values(networkInterfaces()).flat()
  .find((address) => address && address.family === "IPv4" && !address.internal)?.address;
assert.ok(lan, "这台机器没有非回环的 IPv4 地址，验不了 NAVI_LISTEN_HOST");

const reachable = (host: string, port: number) => new Promise<boolean>((resolve) => {
  const socket = connect({ host, port });
  socket.setTimeout(3000);
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  socket.once("error", () => resolve(false));
  socket.once("timeout", () => { socket.destroy(); resolve(false); });
});

// 内置 Monitor 改道 hook：一次不带身份的调用。work 装配里身份闸被 guardMonitorHook 包着，401 也得收口成
// 200 的 deny（非 2xx 在 hook 契约里等于放行，monitor-hook-failsafe.ts）；Hub 不跑 agent，不包。
const monitorHook = (port: number) => fetch(`http://127.0.0.1:${port}/api/hooks/claude-monitor`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Monitor", cwd: project, tool_input: { command: "true" } }),
});

// Hub 的 /api 只该有账号那一层：登录与会话、首启向导、账号管理、本实例的远程访问（多人模式下它自己拒）、
// health，加上 Hub 自己的 /hub/*（绑定码、绑定、健康检查）。按路由表查而不是按模块名查：项目能力也可能混在账号模块里注册（项目成员、项目邀请就曾经是）。
const HUB_API_PREFIXES = ["/auth/", "/users", "/remote-access", "/health", "/hub/"];
const hubApiRoutes = (): { method: string; path: string }[] => {
  const result = spawnSync(process.execPath, ["--import", tsx, "--input-type=module", "-e", `
    const { Hono } = await import("hono");
    const { mountCoreRoutes } = await import(${JSON.stringify(pathToFileURL(join(serverRoot, "src/routes-core.ts")).href)});
    const { mountHubRoutes } = await import(${JSON.stringify(pathToFileURL(join(serverRoot, "src/hub/routes.ts")).href)});
    const api = new Hono();
    mountCoreRoutes(api);
    mountHubRoutes(api);
    console.log(JSON.stringify(api.routes.map(({ method, path }) => ({ method, path }))));
  `], {
    cwd: serverRoot, encoding: "utf8", timeout: 60_000,
    env: { HOME: home, PATH: "/usr/bin:/bin", NAVI_DATA_DIR: join(root, "routes-data"), NAVI_DB: join(root, "routes-data", "navi.db") },
  });
  assert.equal(result.status, 0, `列 Hub 路由表失败：\n${result.stderr}`);
  return JSON.parse(result.stdout.trim().split("\n").at(-1)!);
};

type Booted = { port: number; child: ChildProcess; output: string[]; modules: () => Set<string>; stop: () => Promise<void> };
const running = new Set<ChildProcess>();

/** 起一份服务，等到它报「server on」；`entry` 是相对 server/ 的脚本加参数。 */
async function boot(label: string, env: Record<string, string>, entry = ["src/index.ts"]): Promise<Booted> {
  const port = await freePort();
  const trace = join(root, `trace-${label}.txt`);
  const output: string[] = [];
  const child = spawn(process.execPath, ["--import", hook, "--import", tsx, ...entry], {
    cwd: serverRoot,
    env: {
      HOME: home, PATH: "/usr/bin:/bin", PORT: String(port), NAVI_DATA_DIR: data, NAVI_DB: dbFile,
      // 环境从零拼：不关的话服务一启动就去问本机真装着的 claude（同 test-instance-binding.ts）。
      NAVI_TEST_NO_MODEL_PROBE: "1",
      NAVI_ASSEMBLY_TRACE: trace,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(child);
  child.stdout!.on("data", (d) => output.push(String(d)));
  child.stderr!.on("data", (d) => output.push(String(d)));
  const started = Date.now();
  while (!/server on/.test(output.join(""))) {
    assert.ok(child.exitCode === null, `[${label}] 服务没起来：\n${output.join("")}`);
    assert.ok(Date.now() - started < 60_000, `[${label}] 等服务超时：\n${output.join("")}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const modules = () => new Set(readFileSync(trace, "utf8").split("\n").filter(Boolean)
    .map((line) => line.split(" <- ")[0]!)
    .map((url) => url.includes("/server/src/") ? url.slice(url.indexOf("/server/src/") + "/server/src/".length) : url));
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.exitCode !== null ? resolve(null) : child.once("exit", resolve));
    }
    running.delete(child);
  };
  return { port, child, output, modules, stop };
}

// boot-work.ts 起的、挂的东西各取它的入口模块：这些在 work 装配里一定加载，Hub 里一个都不该有。
// 哨兵接回、CLI 模型刷新、MCP 自检、技能预热所在的模块不逐个列：启动它们的调用只在 boot-work.ts 里
// —— 它没加载，它们就没启动。
const WORK_ONLY = [
  "boot-work.ts",                // 恢复、对账、清扫、MCP 自检、技能预热、调度器、CLI 模型刷新、飞书的总入口
  "reattach.ts",                 // 任务恢复
  "accept-gate-recover.ts",      // 验收门禁对账
  "retro/start.ts",              // 工作回顾
  "schedules.ts",                // 调度器
  "im/channel.ts",               // 飞书
  "system-notify.ts",
  "prerequisite-launch.ts",
  "routes.ts",                   // 项目和任务的路由
  "project-routes.ts",
  "task-routes.ts",
  "task-run-routes.ts",
  "terminal-routes.ts",
  "terminal.ts",
  "preview-proxy.ts",
  "auth/suspend-work.ts",        // 停用账号时停他的任务和日程：只有这台上有任务时才挂
  "runs.ts",                     // 任务的起停（停用账号曾经从账号路由把它带进 Hub）
];

let projectId = "";
let adminKey = "";
const asAdmin = (port: number, path: string, method = "GET") => fetch(`http://127.0.0.1:${port}${path}`, {
  method, headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" }, ...(method === "GET" ? {} : { body: "{}" }),
});
// 项目和任务这一层的代表：项目、任务，以及混在账号模块里注册过的项目成员、项目邀请。
const projectPaths = (id: string): [string, string][] => [
  ["GET", "/api/projects"], ["GET", "/api/tasks"],
  ["GET", `/api/projects/${id}/members`], ["POST", `/api/projects/${id}/members`],
  ["PATCH", `/api/projects/${id}/members/u`], ["DELETE", `/api/projects/${id}/members/u`],
  ["GET", `/api/projects/${id}/invite`], ["POST", `/api/projects/${id}/invite`], ["DELETE", `/api/projects/${id}/invite`],
  ["GET", "/api/auth/project-invite/x"], ["POST", "/api/auth/project-invite/x"],
];

try {
  // ── work 装配：没有 node-pty、只听本机 ───────────────────────────────────────
  const local = await boot("work-local", { NAVI_LISTEN_HOST: "127.0.0.1", NAVI_ASSEMBLY_HIDE_NODE_PTY: "1" });
  {
    const base = `http://127.0.0.1:${local.port}`;
    const health = await (await fetch(`${base}/api/health`)).json() as { ok?: boolean; feishu?: unknown };
    assert.equal(health.ok, true, "没有 node-pty 照样起来、health 照答");
    assert.ok("feishu" in health, "work 装配的 health 带飞书那一段");

    assert.equal(await reachable("127.0.0.1", local.port), true, "NAVI_LISTEN_HOST=127.0.0.1：本机连得上");
    assert.equal(await reachable(lan, local.port), false, `NAVI_LISTEN_HOST=127.0.0.1：从外网卡 ${lan} 连不上`);

    const created = await fetch(`${base}/api/projects`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "p", repoPath: project }),
    });
    assert.ok(created.status < 300, `建项目：${created.status} ${await created.clone().text()}`);
    const { id } = await created.json() as { id: string };
    const terminal = await fetch(`${base}/api/projects/${id}/terminal/sessions`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    assert.equal(terminal.status, 503, "没有 node-pty 时开终端回 503");
    const body = await terminal.json() as { error?: string; terminalUnavailable?: boolean };
    assert.equal(body.terminalUnavailable, true);
    assert.match(body.error ?? "", /没有装终端组件（node-pty）/, "报错说清是缺终端组件");

    const modules = local.modules();
    for (const name of WORK_ONLY) assert.ok(modules.has(name), `work 装配加载了 ${name}`);
    assert.ok(/scheduler started/.test(local.output.join("")), "work 装配起了调度器");
    projectId = id;

    // 转成多人（本机直连走首启向导），后面几份都用这个管理员的密钥。
    const setup = await fetch(`${base}/api/auth/setup`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "multi", adminName: "Admin", dirName: "admin", rootDir: join(root, "users") }),
    });
    assert.ok(setup.status < 300, `转多人：${setup.status} ${await setup.clone().text()}`);
    adminKey = (await setup.json() as { key: string }).key;
    assert.ok(adminKey, "转多人拿到管理员密钥");
  }
  await local.stop();

  // ── 盖不住 127.0.0.1 的监听地址：拒绝启动 ──────────────────────────────────────
  for (const host of ["::1", "localhost", "navi.example.com"]) {
    const result = spawnSync(process.execPath, ["--import", tsx, "src/index.ts"], {
      cwd: serverRoot, encoding: "utf8", timeout: 60_000,
      env: { HOME: home, PATH: "/usr/bin:/bin", PORT: String(await freePort()), NAVI_DATA_DIR: data, NAVI_DB: dbFile,
        NAVI_TEST_NO_MODEL_PROBE: "1", NAVI_LISTEN_HOST: host },
    });
    assert.equal(result.status, 1, `NAVI_LISTEN_HOST=${host} 时拒绝启动：\n${result.stdout}${result.stderr}`);
    assert.ok(result.stderr.includes(`NAVI_LISTEN_HOST=${host} 不支持`), `说清哪个值不行：\n${result.stderr}`);
  }

  // ── 多人（在服务器上干活）：默认仍是 work 装配 ─────────────────────────────────
  const multi = await boot("work-multi", {});
  {
    assert.ok(/多人模式/.test(multi.output.join("")), "库是多人模式");
    const modules = multi.modules();
    for (const name of WORK_ONLY) assert.ok(modules.has(name), `多人默认仍是 work 装配：加载了 ${name}`);
    assert.equal(await reachable(lan, multi.port), true, `不设 NAVI_LISTEN_HOST 时照旧听全部网卡（${lan} 连得上）`);
    const hooked = await monitorHook(multi.port);
    assert.equal(hooked.status, 200, "work 装配的身份闸外面套着 guardMonitorHook：没身份的改道调用也回 200");
    const decision = await hooked.json() as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    assert.equal(decision.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(decision.hookSpecificOutput?.permissionDecisionReason ?? "", /HTTP 401/, "是身份闸拒的、被外面那层收口的");
    assert.equal((await asAdmin(multi.port, `/api/projects/${projectId}/members`)).status, 200, "work 装配有项目成员接口");
  }
  await multi.stop();

  // ── Hub 装配：另一份数据目录经 `navi hub init` 定成 Hub，再经 `navi serve` 起 ──────────────
  const hubData = join(root, "hub-data");
  const hubEnv = { NAVI_DATA_DIR: hubData, NAVI_DB: join(hubData, "navi.db") };
  const init = spawnSync(process.execPath, ["--import", tsx, "src/cli.ts", "hub", "init", "--admin", "Admin", "--public-url", "https://navi.example.com"], {
    cwd: serverRoot, encoding: "utf8", timeout: 60_000, env: { HOME: home, PATH: "/usr/bin:/bin", ...hubEnv },
  });
  assert.equal(init.status, 0, `navi hub init：\n${init.stdout}${init.stderr}`);
  const claimToken = /\/claim\/(\S+)/.exec(init.stdout)?.[1];
  assert.ok(claimToken, `init 打印了领取链接：\n${init.stdout}`);
  const hub = await boot("hub", hubEnv, ["src/cli.ts", "serve"]);
  {
    const claimed = await fetch(`http://127.0.0.1:${hub.port}/api/auth/claim/${claimToken}`, { method: "POST" });
    assert.equal(claimed.status, 200, `领取管理员密钥：${await claimed.clone().text()}`);
    adminKey = (await claimed.json() as { key: string }).key;
    const log = hub.output.join("");
    assert.ok(/server on http:\/\/localhost:\d+（Hub）/.test(log), `navi serve 起的是 Hub 装配：\n${log}`);
    const health = await (await fetch(`http://127.0.0.1:${hub.port}/api/health`)).json() as { ok?: boolean; feishu?: unknown };
    assert.equal(health.ok, true, "Hub 的 health 照答");
    assert.ok(!("feishu" in health), "Hub 不碰飞书，health 不报那一段");
    const state = await fetch(`http://127.0.0.1:${hub.port}/api/auth/state`);
    assert.equal(state.status, 200, "登录那一层在");
    assert.notEqual((await monitorHook(hub.port)).status, 200, "Hub 不跑 agent，身份闸外面不套改道那一层");

    assert.equal((await asAdmin(hub.port, "/api/users")).status, 200, "管理员密钥在 Hub 上照样能用，账号接口在");
    for (const [method, path] of projectPaths(projectId)) {
      const response = await asAdmin(hub.port, path, method);
      assert.equal(response.status, 404, `Hub 上没有 ${method} ${path}（回了 ${response.status}）`);
      assert.match(((await response.json()) as { error?: string }).error ?? "", /不存在/);
    }

    const modules = hub.modules();
    for (const name of WORK_ONLY) assert.ok(!modules.has(name), `Hub 装配不该加载 ${name}`);
    assert.ok(![...modules].some((url) => url.includes("node-pty")), "Hub 碰都没碰 node-pty");
    assert.ok(!/scheduler started/.test(log), "Hub 没起调度器");
  }
  await hub.stop();

  // ── Hub 的 /api 路由表 ───────────────────────────────────────────────────────
  {
    const routes = hubApiRoutes();
    assert.ok(routes.some((r) => r.path === "/auth/login"), "路由表列得出来");
    const stray = routes.filter((r) => !HUB_API_PREFIXES.some((prefix) => r.path.startsWith(prefix)) || /project/i.test(r.path));
    assert.deepEqual(stray, [], "Hub 的 /api 只有账号那一层");
  }

  // ── navi 命令行的其余几条 ─────────────────────────────────────────────────────
  const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", tsx, "src/cli.ts", ...args], {
    cwd: serverRoot, encoding: "utf8", timeout: 60_000, env: { HOME: home, PATH: "/usr/bin:/bin" },
  });
  const help = cli();
  assert.equal(help.status, 0);
  assert.match(help.stdout, /navi serve/);
  assert.match(help.stdout, /navi hub/);
  assert.equal(cli("hub").status, 0, "hub 子命令组在");
  const unknown = cli("bogus");
  assert.equal(unknown.status, 2, "不认识的命令退出码 2");
  assert.match(unknown.stderr, /不认识的命令：bogus/);
  assert.equal(cli("hub", "bogus").status, 2, "hub 下不认识的命令退出码 2");
  for (const name of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
    assert.equal(cli("hub", name).status, 2, `原型上的键 ${name} 不是命令`);
  }

  console.log("✓ server-assembly：缺 node-pty 照常起、只听本机、work/Hub 两种装配、navi 命令行入口");
} finally {
  for (const child of running) child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
}
