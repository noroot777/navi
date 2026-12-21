// Hub 账号层（docs/hub.md 2.1、2.4、6.1、10.3、10.5；auth/workplace.ts、auth/setup-token.ts、hub/*）。
//
//   · 模式转换判据：每一种「从哪到哪」都钉一遍（纯函数），再挑几种经 `navi hub init` 在真库上走一遍；
//   · 还没设置的 Linux 服务器版：外网卡来的、本机直连没带令牌的、经「nginx 缺省配置」（改写 Host、不带
//     X-Forwarded-For）进来的，一律拒，抢不到管理员；设置过之后机主自用转多人不再要令牌；
//   · 服务跑着时 `navi hub init` 一律拒（跑着的服务按旧模式收写入）；停用的管理员不能被补做沿用；
//   · init 之后：Hub 的首启向导不开（领链接之前公网的人不能「补做」把管理员密钥领走），「在服务器上干活」
//     的实例补做那一档要令牌；
//   · Hub 上建账号不要目录名、/api/hub/* 的绑定码 → /_hub/bind → 绑定列表 → 解绑；
//   · 管理命令 init / invite / reset-admin / users / bindings / unbind。
//
// 起的都是真服务（临时 HOME / 数据根、随机端口）。跑法：npm -w server run test:hub-accounts
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Agent, createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import { createRequire } from "node:module";
import { createServer as createNetServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hubBindCanonical } from "@navi/shared/hub";
import { workplaceTransitionRefusal, type WorkplaceTransitionFrom } from "../src/auth/workplace.js";

const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href;
const hook = pathToFileURL(fileURLToPath(new URL("./server-assembly-hook.mjs", import.meta.url))).href;
const serverRoot = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "navi-hub-accounts-"));
const home = join(root, "home");
mkdirSync(home, { recursive: true });
const PUBLIC = "https://navi.example.com";

const lan = Object.values(networkInterfaces()).flat()
  .find((address) => address && address.family === "IPv4" && !address.internal)?.address;
assert.ok(lan, "这台机器没有非回环的 IPv4 地址，验不了「外网卡来的请求」");

const freePort = () => new Promise<number>((resolve) => {
  const probe = createNetServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});

const envFor = (data: string, extra: Record<string, string> = {}) => ({
  HOME: home, PATH: "/usr/bin:/bin", NAVI_DATA_DIR: data, NAVI_DB: join(data, "navi.db"), NAVI_TEST_NO_MODEL_PROBE: "1", ...extra,
});

/** `navi …`，回退出码和全部输出。 */
function navi(data: string, args: string[], extra: Record<string, string> = {}, imports: string[] = []) {
  const result = spawnSync(process.execPath, [...imports, "--import", tsx, "src/cli.ts", ...args], {
    cwd: serverRoot, encoding: "utf8", timeout: 60_000, env: envFor(data, extra),
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

const claimTokenIn = (text: string): string => {
  const token = /\/claim\/(\S+)/.exec(text)?.[1];
  assert.ok(token, `输出里有领取链接：\n${text}`);
  return token;
};

type Booted = { port: number; log: () => string; stop: () => Promise<void> };
const running = new Set<ChildProcess>();

/** 经 `navi serve` 起一份（Linux 服务器版的入口），不设 NAVI_LISTEN_HOST：外网卡也连得上，好验「从外面来的」。 */
async function serve(label: string, data: string): Promise<Booted> {
  const port = await freePort();
  const output: string[] = [];
  const child = spawn(process.execPath, ["--import", tsx, "src/cli.ts", "serve"], {
    cwd: serverRoot, env: { ...envFor(data), PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"],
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
  return {
    port,
    log: () => output.join(""),
    stop: async () => {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise((resolve) => child.exitCode !== null ? resolve(null) : child.once("exit", resolve));
      }
      running.delete(child);
    },
  };
}

// 自己的连接池：跑测试的这台机器可能开着 NODE_USE_ENV_PROXY，全局那个会把回环请求也送进系统代理。
const direct = new Agent();

type Reply = { status: number; headers: IncomingHttpHeaders; text: string; json: () => any };

/** 不经 fetch：要能自己写 Host 头（fetch 不许），也要能直连外网卡的地址。 */
function http(host: string, port: number, method: string, path: string, options: { headers?: Record<string, string>; body?: unknown } = {}) {
  return new Promise<Reply>((resolve, reject) => {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = request({ agent: direct, host, port, method, path, headers: { ...(body ? { "content-type": "application/json" } : {}), ...options.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode!, headers: res.headers, text, json: () => JSON.parse(text) });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * 「nginx 缺省配置」：`proxy_pass http://127.0.0.1:<端口>;` 什么都不加。它把 Host 改写成上游地址
 * （`$proxy_host`）、不带 X-Forwarded-For、连接从 127.0.0.1 发出 —— 公网来的请求到了 Navi 那里，和本机
 * 直连长得一模一样。
 */
async function defaultNginx(upstream: number): Promise<{ port: number; close: () => void }> {
  const port = await freePort();
  const proxy: Server = createServer((req, res) => {
    const headers = { ...req.headers, host: `127.0.0.1:${upstream}`, connection: "close" };
    const up = request({ agent: direct, host: "127.0.0.1", port: upstream, method: req.method, path: req.url, headers }, (r) => {
      res.writeHead(r.statusCode!, r.headers);
      r.pipe(res);
    });
    up.on("error", (error) => { res.statusCode = 502; res.end(String(error)); });
    req.pipe(up);
  });
  await new Promise<void>((resolve) => proxy.listen(port, "127.0.0.1", resolve));
  return { port, close: () => proxy.close() };
}

/** 公网上的人经 nginx 打进来：Host 写的是域名，但 nginx 会把它改掉。 */
const viaNginx = (nginx: { port: number }, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  http("127.0.0.1", nginx.port, method, path, { body, headers: { host: "navi.example.com", ...headers } });

const grab = { mode: "multi", adminName: "Mallory", dirName: "mallory", rootDir: join(root, "mallory") };

try {
  // ── 1. 转换判据：每一种都钉一遍 ──────────────────────────────────────────────
  {
    const from = (over: Partial<WorkplaceTransitionFrom>): WorkplaceTransitionFrom => ({
      mode: "", workplace: "server", projects: 0, loginableAdmins: 0, singleOnlyRefusal: null, ...over,
    });
    const allowed = (f: WorkplaceTransitionFrom, to: "local" | "server") => assert.equal(workplaceTransitionRefusal(f, to), null, `${JSON.stringify(f)} → ${to} 应允许`);
    const refused = (f: WorkplaceTransitionFrom, to: "local" | "server", why: RegExp) =>
      assert.match(workplaceTransitionRefusal(f, to) ?? "", why, `${JSON.stringify(f)} → ${to} 应拒绝`);
    allowed(from({}), "local");
    allowed(from({}), "server");
    refused(from({ mode: "single" }), "local", /自用实例，不能改成 Hub/);
    refused(from({ mode: "single" }), "server", /自用实例/);
    allowed(from({ mode: "multi" }), "local");
    allowed(from({ mode: "multi", loginableAdmins: 2 }), "local");
    refused(from({ mode: "multi", projects: 3, loginableAdmins: 1 }), "local", /库里有 3 个项目/);
    refused(from({ mode: "multi", projects: 1 }), "local", /库里有 1 个项目/);
    allowed(from({ mode: "multi" }), "server");
    refused(from({ mode: "multi", loginableAdmins: 1 }), "server", /已经是多人模式/);
    refused(from({ mode: "multi", workplace: "local" }), "server", /不能改回/);
    refused(from({ mode: "multi", workplace: "local", loginableAdmins: 1 }), "server", /不能改回/);
    allowed(from({ mode: "multi", workplace: "local" }), "local");
    refused(from({ mode: "multi", workplace: "local", loginableAdmins: 1 }), "local", /已经是 Hub.*reset-admin/);
    for (const mode of ["", "single", "multi"] as const) {
      for (const to of ["local", "server"] as const) refused(from({ mode, singleOnlyRefusal: "自用版" }), to, /自用版/);
    }
  }

  // ── 2. 还没设置的 Linux 服务器版：谁都抢不到管理员 ─────────────────────────────
  const fresh = join(root, "fresh");
  {
    const server = await serve("fresh", fresh);
    const token = /setup-token: (\S+)/.exec(server.log())?.[1];
    assert.ok(token, `启动日志里打了设置令牌：\n${server.log()}`);
    const nginx = await defaultNginx(server.port);
    const local = (method: string, path: string, options: { headers?: Record<string, string>; body?: unknown } = {}) =>
      http("127.0.0.1", server.port, method, path, options);

    for (const path of ["/api/auth/state", "/api/health", "/", "/api/projects"]) {
      assert.equal((await http(lan, server.port, "GET", path)).status, 403, `外网卡来的 GET ${path} 拒`);
      assert.equal((await local("GET", path)).status, 403, `本机直连、没带令牌的 GET ${path} 也拒`);
      const proxied = await viaNginx(nginx, "GET", path);
      assert.equal(proxied.status, 403, `经缺省 nginx 的 GET ${path} 拒：${proxied.text}`);
    }
    const refusal = (await local("GET", "/api/auth/state")).json();
    assert.equal(refusal.needsHubInit, true);
    assert.match(refusal.error, /navi hub init/, "说清该去服务器上执行什么");

    for (const attempt of [
      () => http(lan, server.port, "POST", "/api/auth/setup", { body: grab }),
      () => local("POST", "/api/auth/setup", { body: grab }),
      () => viaNginx(nginx, "POST", "/api/auth/setup", grab),
      () => viaNginx(nginx, "POST", "/api/auth/setup", grab, { "x-navi-setup-token": randomBytes(24).toString("base64url") }),
      () => viaNginx(nginx, "POST", "/api/auth/setup", { ...grab, mode: "single" }),
    ]) {
      assert.equal((await attempt()).status, 403, "抢管理员 / 抢机主一律 403");
    }
    // 从外网卡带着令牌也不行：令牌之外还要本机直连。
    assert.equal((await http(lan, server.port, "GET", "/api/auth/state", { headers: { "x-navi-setup-token": token } })).status, 403);

    // 缺省 nginx 进来的请求被当成了本机直连 —— 挡住它的只有令牌（这正是要令牌的原因）。
    assert.equal((await viaNginx(nginx, "GET", "/api/auth/state", undefined, { "x-navi-setup-token": token })).status, 200);

    const withToken = await local("GET", "/api/auth/state", { headers: { "x-navi-setup-token": token } });
    assert.equal(withToken.status, 200);
    assert.equal(withToken.json().needsSetup, true, "被拒了那么多次，实例还是没设置过");
    // 浏览器经 ssh -L 打开 `/?setup=<令牌>`：换成 cookie，页面后续请求不带参数也认。
    const page = await local("GET", `/?setup=${encodeURIComponent(token)}`);
    assert.notEqual(page.status, 403, "带令牌打开页面放行（这份检出没构建前端时是 503，不是闸挡的）");
    const cookie = String(page.headers["set-cookie"] ?? "").split(";")[0]!;
    assert.match(cookie, /^navi_setup=/);
    assert.equal((await local("GET", "/api/auth/state", { headers: { cookie } })).status, 200, "cookie 照样认");

    const done = await local("POST", "/api/auth/setup", { headers: { cookie }, body: { mode: "single" } });
    assert.equal(done.status, 200, `带令牌的本机直连做得了首次设置：${done.text}`);
    // 服务跑着时不许改模式：跑着的服务按启动时的模式装配、缓存着模式，改了库它照旧按旧的收写入。
    const busy = navi(fresh, ["hub", "init", "--admin", "张三", "--workplace", "server"]);
    assert.equal(busy.status, 1, busy.out);
    assert.match(busy.out, /服务正在用这份数据.*先停服务/);
    // 自用 → 多人是已经认出来的机主在转，不是首次设置：令牌早用掉了，照常能盘点、能转。
    const preflight = await local("GET", "/api/auth/setup/preflight");
    assert.equal(preflight.status, 200, `自用转多人之前的盘点不要令牌：${preflight.text}`);
    const toMulti = await local("POST", "/api/auth/setup", { body: { mode: "multi", adminName: "Owner", dirName: "owner", rootDir: join(root, "owner-users") } });
    assert.equal(toMulti.status, 200, `自用转多人不要令牌：${toMulti.text}`);
    assert.ok(toMulti.json().key, "转完拿到管理员密钥");
    nginx.close();
    await server.stop();
  }

  // 自用实例不能改成 Hub（真库：先建表，再把模式写成自用）。
  {
    const singleData = join(root, "single");
    assert.equal(navi(singleData, ["hub", "users"]).status, 1, "还没设置的库没有账号可列");
    const sqlite = new DatabaseSync(join(singleData, "navi.db"));
    sqlite.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('instanceMode', ?)").run(JSON.stringify("single"));
    sqlite.close();
    const single = navi(singleData, ["hub", "init", "--admin", "张三", "--public-url", PUBLIC]);
    assert.equal(single.status, 1, single.out);
    assert.match(single.out, /自用实例，不能改成 Hub/);
  }

  // ── 3. `navi hub init` 建出 Hub；领链接之前公网的人也补做不了 ────────────────────
  const hubData = join(root, "hub");
  const init = navi(hubData, ["hub", "init", "--admin", "张三", "--public-url", `${PUBLIC}/`]);
  assert.equal(init.status, 0, init.out);
  assert.match(init.out, /已设成：Hub/);
  assert.ok(init.out.includes(`${PUBLIC}/claim/`), `领取链接用的是公网地址：\n${init.out}`);
  assert.match(init.out, /systemctl start navi/, "说了接下来起服务");
  const adminClaim = claimTokenIn(init.out);
  const resumedInit = navi(hubData, ["hub", "init", "--admin", "张三"]);
  assert.equal(resumedInit.status, 0, `管理员还没领密钥时可以补做：\n${resumedInit.out}`);
  assert.match(resumedInit.out, /已补完设置/);
  const adminClaim2 = claimTokenIn(resumedInit.out);
  assert.notEqual(adminClaim2, adminClaim);

  const hub = await serve("hub", hubData);
  const nginx = await defaultNginx(hub.port);
  const api = (method: string, path: string, key?: string, body?: unknown) =>
    http("127.0.0.1", hub.port, method, path, { body, headers: key ? { authorization: `Bearer ${key}` } : {} });
  let adminKey = "";
  let memberKey = "";
  {
    assert.ok(!/setup-token/.test(hub.log()), "Hub 不打设置令牌：它没有网页向导");
    const state = (await viaNginx(nginx, "GET", "/api/auth/state")).json();
    assert.equal(state.mode, "multi");
    assert.equal(state.workplace, "local");
    assert.equal(state.needsSetup, false, "管理员还没领密钥，向导也不出");
    for (const attempt of [() => viaNginx(nginx, "POST", "/api/auth/setup", grab), () => api("POST", "/api/auth/setup", undefined, grab)]) {
      const response = await attempt();
      assert.equal(response.status, 409, `Hub 的补做向导对谁都不开：${response.text}`);
      assert.match(response.json().error, /navi hub reset-admin/);
    }
    assert.equal((await api("GET", `/api/auth/claim/${adminClaim}`)).json().invalid, "这条邀请链接已被管理员作废", "补做那一遍顶掉了第一条链接");
    const info = (await api("GET", `/api/auth/claim/${adminClaim2}`)).json();
    assert.equal(info.host, "navi.example.com", "领取页说的是 Hub 的域名");
    const claimed = await viaNginx(nginx, "POST", `/api/auth/claim/${adminClaim2}`);
    assert.equal(claimed.status, 200, claimed.text);
    adminKey = claimed.json().key;
    assert.equal(claimed.json().user.name, "张三", "领到的是 init 建出的那个管理员");
    assert.equal(claimed.json().user.role, "admin");
    assert.match((await api("GET", "/api/auth/recovery-hint", adminKey)).json().command, /navi hub reset-admin/);
    assert.equal((await api("GET", "/api/hub/health")).json().ok, true, "Hub 的健康检查免登录");
    const me = (await api("GET", "/api/auth/state", adminKey)).json();
    assert.equal(me.user.name, "张三");
    assert.equal(me.homeDir, null, "Hub 上没有每人目录");

    // Hub 上建账号：不要目录名和 git 信息，传了也不收。
    const created = await api("POST", "/api/users", adminKey, { name: "李四", dirName: "lisi", gitName: "x", gitEmail: "x@y" });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.json().user.dirName, "");
    assert.equal(created.json().user.gitEmail, "");
    const member = await api("POST", `/api/auth/claim/${created.json().inviteUrl.split("/").at(-1)}`);
    memberKey = member.json().key;
    assert.ok(memberKey);
  }

  // ── 4. 绑定码 → /_hub/bind → 绑定列表 → 解绑 ────────────────────────────────
  const machine = generateKeyPairSync("ed25519");
  const publicKey = machine.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  let fingerprint = "";
  {
    assert.equal((await api("POST", "/api/hub/bind-code")).status, 401, "没登录拿不到绑定码");
    const { code, expiresAt } = (await api("POST", "/api/hub/bind-code", adminKey)).json();
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.ok(Date.parse(expiresAt) - Date.now() <= 10 * 60_000 + 5_000, "10 分钟有效");
    const signed = (hubHost: string, input = code) => {
      const ts = Date.now();
      const nonce = randomBytes(16).toString("hex");
      const signature = sign(null, Buffer.from(hubBindCanonical({ hubHost, ts, nonce, code: input })), machine.privateKey).toString("base64");
      return { code: input, publicKey, ts, nonce, signature, machineName: "张三的 MacBook" };
    };
    const wrongHost = await api("POST", "/_hub/bind", undefined, signed("evil.example.com"));
    assert.equal(wrongHost.status, 401, "签给别的 Hub 的不收");
    const stale = { ...signed("navi.example.com"), ts: Date.now() - 10 * 60_000 };
    assert.equal((await api("POST", "/_hub/bind", undefined, stale)).status, 400, "时间戳太旧不收");
    const lowercase = signed("navi.example.com", code.toLowerCase().replaceAll("-", " "));
    const bound = await viaNginx(nginx, "POST", "/_hub/bind", lowercase);
    assert.equal(bound.status, 200, `抄码时大小写和分隔符不算数：${bound.text}`);
    assert.equal(bound.json().user.name, "张三");
    fingerprint = bound.json().fingerprint;
    assert.match(fingerprint, /^[0-9a-f]{64}$/);
    assert.equal((await api("POST", "/_hub/bind", undefined, lowercase)).status, 400, "同一个码不能用第二次");

    const all = (await api("GET", "/api/hub/bindings", adminKey)).json();
    assert.equal(all.length, 1);
    assert.equal(all[0].machineName, "张三的 MacBook");
    assert.deepEqual((await api("GET", "/api/hub/bindings", memberKey)).json(), [], "成员只看得到自己的");
    assert.equal((await api("DELETE", `/api/hub/bindings/${fingerprint}`, memberKey)).status, 404, "成员解不了别人的");

    // 换绑：同一台机器拿李四的码再绑一次，就从张三名下挪走（一台机器只属于一个账号）。
    const memberCode = (await api("POST", "/api/hub/bind-code", memberKey)).json().code;
    assert.equal((await api("POST", "/_hub/bind", undefined, signed("navi.example.com", memberCode))).status, 200);
    const moved = (await api("GET", "/api/hub/bindings", adminKey)).json();
    assert.deepEqual(moved.map((b: { userName: string }) => b.userName), ["李四"]);
    assert.equal((await api("DELETE", `/api/hub/bindings/${fingerprint}`, memberKey)).status, 200, "自己的能解");
    assert.deepEqual((await api("GET", "/api/hub/bindings", adminKey)).json(), []);
    // 再绑回张三，给下面的命令行用。
    const again = (await api("POST", "/api/hub/bind-code", adminKey)).json().code;
    assert.equal((await api("POST", "/_hub/bind", undefined, signed("navi.example.com", again))).status, 200);
  }
  nginx.close();

  // ── 5. 管理命令（服务跑着也能执行）─────────────────────────────────────────────
  {
    const users = navi(hubData, ["hub", "users"]);
    assert.equal(users.status, 0, users.out);
    assert.match(users.out, /张三\t管理员\t正常\t已领密钥/);
    assert.match(users.out, /李四\t成员\t正常\t已领密钥/);
    assert.ok(users.out.includes("本机 "), "Hub 上列出谁绑了本机");

    const listed = navi(hubData, ["hub", "bindings"]);
    assert.equal(listed.status, 0, listed.out);
    assert.ok(listed.out.includes(fingerprint) && listed.out.includes("张三的 MacBook"), listed.out);

    const running = navi(hubData, ["hub", "init", "--admin", "王五", "--public-url", PUBLIC]);
    assert.equal(running.status, 1, "服务跑着时 init 一律拒");
    assert.match(running.out, /先停服务/);

    const invite = navi(hubData, ["hub", "invite", "李四"]);
    assert.equal(invite.status, 0, invite.out);
    assert.equal((await api("GET", "/api/users", memberKey)).status, 401, "invite 之后他原来的密钥当场作废");
    const reclaimed = await api("POST", `/api/auth/claim/${claimTokenIn(invite.out)}`);
    assert.equal(reclaimed.json().user.name, "李四");
    assert.equal(navi(hubData, ["hub", "invite", "赵六"]).status, 1, "没有这个人");

    const reset = navi(hubData, ["hub", "reset-admin"]);
    assert.equal(reset.status, 0, reset.out);
    assert.equal((await api("GET", "/api/users", adminKey)).status, 401, "reset-admin 之后管理员原来的密钥作废");
    const admin = await api("POST", `/api/auth/claim/${claimTokenIn(reset.out)}`);
    assert.equal(admin.json().user.name, "张三");
    assert.equal(admin.json().user.role, "admin");
    assert.equal(navi(hubData, ["hub", "reset-admin", "李四"]).status, 1, "李四不是管理员");

    assert.equal(navi(hubData, ["hub", "unbind", "1234"]).status, 1, "太短的指纹对不上任何一条");
    const unbind = navi(hubData, ["hub", "unbind", fingerprint.slice(0, 12).toUpperCase()]);
    assert.equal(unbind.status, 0, unbind.out);
    assert.match(unbind.out, /已解绑：张三/);
    assert.match(navi(hubData, ["hub", "bindings"]).out, /还没有本机绑定/);
    assert.equal(navi(hubData, ["hub", "unbind", "张三"]).status, 1, "已经没有可解的了");
    assert.equal(navi(hubData, ["hub", "init", "--admin", "x", "--bogus", "1"]).status, 2, "不认识的参数退出码 2");
  }
  await hub.stop();
  {
    const reinit = navi(hubData, ["hub", "init", "--admin", "王五", "--public-url", PUBLIC]);
    assert.equal(reinit.status, 1, "已经有能登录的管理员时不能再 init");
    assert.match(reinit.out, /已经是 Hub 了.*reset-admin/);
    const back = navi(hubData, ["hub", "init", "--admin", "张三", "--workplace", "server"]);
    assert.equal(back.status, 1);
    assert.match(back.out, /不能改回/);
  }

  // ── 6. 「在服务器上干活」：缺件检查、补做要令牌、空库才能改成 Hub ──────────────────
  const work = join(root, "work");
  {
    const bare = join(root, "bare-bin");
    mkdirSync(bare, { recursive: true });
    const gaps = navi(work, ["hub", "init", "--admin", "Carol", "--workplace", "server"], { PATH: bare, NAVI_ASSEMBLY_HIDE_NODE_PTY: "1" }, ["--import", hook]);
    assert.equal(gaps.status, 0, gaps.out);
    assert.match(gaps.out, /已设成：多人模式，大家在这台服务器上干活/);
    assert.match(gaps.out, /agent CLI（claude、codex 一个都没找到）：没法跑任务。补法：/);
    assert.match(gaps.out, /git：.*apt install git/);
    assert.match(gaps.out, /终端组件（node-pty）：.*没有补法/);
    const carolClaim = claimTokenIn(gaps.out);

    // 补做（管理员还没领密钥）再跑一遍，这次 PATH 上有 git 和 claude：只剩终端组件。
    for (const bin of ["git", "claude"]) {
      writeFileSync(join(bare, bin), "#!/bin/sh\n");
      chmodSync(join(bare, bin), 0o755);
    }
    const resumed = navi(work, ["hub", "init", "--admin", "Carol", "--workplace", "server"], { PATH: bare, NAVI_ASSEMBLY_HIDE_NODE_PTY: "1" }, ["--import", hook]);
    assert.equal(resumed.status, 0, resumed.out);
    assert.match(resumed.out, /已补完设置/);
    assert.doesNotMatch(resumed.out, /agent CLI|git：/);
    assert.match(resumed.out, /终端组件（node-pty）/);

    const server = await serve("work", work);
    assert.match(server.log(), /setup-token: .*\n.*navi hub reset-admin/, "管理员还没领密钥：打令牌并指路 reset-admin");
    const proxy = await defaultNginx(server.port);
    const state = (await viaNginx(proxy, "GET", "/api/auth/state")).json();
    assert.equal(state.needsSetup, true, "这种实例照旧出补做向导");
    assert.equal(state.workplace, "server");
    const stolen = await viaNginx(proxy, "POST", "/api/auth/setup", { ...grab, adminName: "Carol", dirName: "carol", rootDir: join(work, "users") });
    assert.equal(stolen.status, 403, `补做那一档经缺省 nginx 进来也抢不走管理员：${stolen.text}`);
    assert.equal((await http("127.0.0.1", server.port, "GET", `/api/auth/claim/${claimTokenIn(resumed.out)}`)).json().invalid, undefined, "链接还是好的");
    // 空的多人实例在跑着时改成 Hub：拒。不拒的话这份服务照旧按多人装配收项目，重启成 Hub 后那些项目再也打不开。
    const live = navi(work, ["hub", "init", "--admin", "Carol", "--public-url", PUBLIC]);
    assert.equal(live.status, 1, live.out);
    assert.match(live.out, /服务正在用这份数据.*先停服务/);
    proxy.close();
    await server.stop();
    assert.notEqual(carolClaim, claimTokenIn(resumed.out));

    // 有项目就不能改成 Hub；项目清空了就能，账号原样留下、管理员沿用原来的密钥。
    const sqlite = new DatabaseSync(join(work, "navi.db"));
    sqlite.prepare("UPDATE users SET key_hash = 'scrypt$x$y', status = 'active' WHERE name = 'Carol'").run();
    sqlite.prepare("INSERT INTO projects (id, name, repo_path, created_at) VALUES ('p1', 'p', '/tmp/p', '2026-12-21')").run();
    const blocked = navi(work, ["hub", "init", "--admin", "Carol", "--public-url", PUBLIC]);
    assert.equal(blocked.status, 1, blocked.out);
    assert.match(blocked.out, /库里有 1 个项目，不能改成 Hub/);
    sqlite.prepare("DELETE FROM projects").run();
    const converted = navi(work, ["hub", "init", "--admin", "Carol", "--public-url", PUBLIC]);
    assert.equal(converted.status, 0, converted.out);
    assert.match(converted.out, /已改成：Hub/);
    assert.match(converted.out, /沿用已有的账号/);
    assert.match(converted.out, /手上已经有密钥/);
    const setting = (key: string) => JSON.parse((sqlite.prepare("SELECT value FROM app_settings WHERE key = ?").get(key) as { value: string }).value);
    const settings = { instanceMode: setting("instanceMode"), workplace: setting("workplace"), hubPublicUrl: setting("hubPublicUrl") };
    assert.equal(settings.instanceMode, "multi");
    assert.equal(settings.workplace, "local");
    assert.equal(settings.hubPublicUrl, PUBLIC);
    sqlite.close();
    assert.match(navi(work, ["hub", "users"]).out, /Carol\t管理员/);

    // 唯一的管理员被停用：判据当它是「没人能登录」放行补做，但不能沿用一个登录不进来的账号报成功。
    const db = new DatabaseSync(join(work, "navi.db"));
    db.prepare("UPDATE users SET status = 'suspended' WHERE name = 'Carol'").run();
    db.close();
    const suspended = navi(work, ["hub", "init", "--admin", "Carol"]);
    assert.equal(suspended.status, 1, suspended.out);
    assert.match(suspended.out, /已被停用.*navi hub reset-admin Carol/);
  }

  // ── 7. 桌面版 / 本机自用开关：一律不能 init ────────────────────────────────────
  {
    const result = navi(join(root, "desktop"), ["hub", "init", "--admin", "x", "--public-url", PUBLIC], { NAVI_LOCAL_ONLY: "1" });
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /本机自用模式/);
    const noUrl = navi(join(root, "no-url"), ["hub", "init", "--admin", "x"]);
    assert.equal(noUrl.status, 1, "Hub 要带 --public-url");
    assert.match(noUrl.out, /--public-url/);
    assert.equal(navi(join(root, "bad-url"), ["hub", "init", "--admin", "x", "--public-url", "https://a.com/x?y"]).status, 1, "公网地址只写到域名");
  }

  console.log("✓ hub-accounts：转换判据、init 前一律拒（含缺省 nginx）、自用转多人不要令牌、服务在跑不许 init、Hub 不开补做、绑定码与绑定、管理命令");
} finally {
  for (const child of running) child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
}
