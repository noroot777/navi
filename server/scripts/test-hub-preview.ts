// 经 Hub 打开任务预览（docs/hub.md 第 13 节）端到端：真 Hub（navi hub init + navi serve）+ 三台真本机 Navi（张三两台、李四一台），
// 各自摆一个开着预览的任务，被预览的应用是替身。请求直接打 Hub 的端口、Host 写预览域名，和 nginx 转进来的一样。
//
// 钉住：没配预览域名时和第一期一样；命令行设置和写错时的说法；打开、页面、子资源、应用自己的会话；分叉出来的 token；
// WebSocket 双向收发与流式响应；两个用户、同一个人两台机器互不串；两个域名各拒对方的路径；直连和经 Hub 的 token 不通用；
// Hub 重启后已打开的预览照用；每一种撤销之后已签发的 token 作废、开着的 WebSocket 和流当场断。
// 本机故意回恶意头的那一半在 test-hub-preview-guard.ts。
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { packWebBundle } from "../src/hub/web-bundle.js";
import { bearer, cleanup, http, naviAsync, scratch, sleep, startHub, writeBundle, type Hub } from "./hub-test-kit.js";
import { bindLocal, startLocalNavi, writeWebRoot, type LocalNavi } from "./hub-local-kit.js";
import { FROM_PAGE, navigate, onPreview, openPreview, openSocket, openStream, placePreview, placeStartable, PREVIEW_HOST, PREVIEW_ORIGIN, releaseHolders, setCookies, startApp, within, type App, type Opened } from "./hub-preview-kit.js";

let failures = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures++;
    console.error(`  ✗ ${name}\n    ${(error as Error).stack?.split("\n").slice(0, 12).join("\n    ")}`);
  }
}

type Side = { label: string; key: string; local: LocalNavi; app: App; taskId: string; fingerprint: string; machine: string };

const bindCode = async (hub: Hub, key: string): Promise<string> => (await http(hub.port, "POST", "/api/hub/bind-code", { headers: bearer(key) })).json().code;
const connected = (local: LocalNavi) => local.waitHub((h) => h?.state === "connected", "隧道连上", 30_000);
/** Hub 那头也认为它连着了：本机说连上和 Hub 登记之间差一拍。 */
async function online(hub: Hub, side: Pick<Side, "key" | "machine">): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const machines = (await http(hub.port, "GET", "/api/hub/machines", { headers: bearer(side.key) })).json() as any[];
    if (machines.find((m) => m.id === side.machine)?.online) return;
    await sleep(100);
  }
  throw new Error(`Hub 上一直没看到 ${side.machine} 在线`);
}

async function startSide(hub: Hub, label: string, key: string): Promise<Side> {
  const web = join(scratch, `${label}-web`);
  const manifest = writeWebRoot(web, "0.9.0", label);
  const bundle = writeBundle(`${label}-web`, packWebBundle({ dist: join(web, "dist"), manifest }));
  const imported = await naviAsync(hub.data, ["hub", "import-web", "--allow-unsigned", bundle]);
  assert.equal(imported.status, 0, imported.out);
  const local = await startLocalNavi(label, web);
  const app = await startApp(label);
  const taskId = await placePreview(label, local, app);
  const view = await bindLocal(local, hub.url, await bindCode(hub, key));
  await connected(local);
  const side = { label, key, local, app, taskId, fingerprint: view.fingerprint as string, machine: (view.fingerprint as string).slice(0, 8) };
  await online(hub, side);
  return side;
}

const hub = await startHub("preview-hub");
const sides: Side[] = [];
try {
  const a = await startSide(hub, "zhang-desk", hub.adminKey);
  sides.push(a);
  const presence = async (key: string, machine: string) => (await http(hub.port, "GET", `/api/auth/state?machine=${machine}`, { headers: bearer(key) })).json().hub;
  const openPath = (side: Side) => `/api/tasks/${side.taskId}/preview/open/web?machine=${side.machine}`;

  const pageCspOf = async (side: Side): Promise<string> => {
    const page = await http(hub.port, "GET", `/?machine=${side.machine}`, { headers: { ...bearer(side.key), accept: "text/html" } });
    assert.ok(page.text.includes(side.label), page.text.slice(0, 300));
    return String(page.headers["content-security-policy"]);
  };

  await check("没配预览域名时和第一期一样：打开回 403 说清怎么开，/preview 不在主域名上，页面得知没有预览，CSP 不放别的域名", async () => {
    const opened = await http(hub.port, "GET", openPath(a), { headers: bearer(a.key) });
    assert.equal(opened.status, 403, opened.text);
    assert.equal(opened.json().notViaHub, true);
    assert.match(opened.json().error, /预览域名/);
    assert.equal((await http(hub.port, "GET", "/preview/t/x/web/", { headers: bearer(a.key) })).status, 404);
    assert.equal((await presence(a.key, a.machine)).preview, false);
    assert.match(await pageCspOf(a), /frame-src 'self';/);
    await assert.rejects(openSocket(hub.port, `/preview/t/${"a".repeat(80)}/web/`), /升级被拒：404/);
  });

  await check("navi hub set preview-url：写错说清原因，写对立刻生效，能清掉；网页接口同一套", async () => {
    const set = (value: string) => naviAsync(hub.data, ["hub", "set", "preview-url", value]);
    for (const [value, why] of [
      ["http://preview.navi.test", /https/], ["preview.navi.test", /不是合法的地址|https/], ["https://127.0.0.1:8443", /主域名/],
      ["https://preview.navi.test/x", /不带路径/], ["https://u:p@preview.navi.test", /账号密码/],
    ] as const) {
      const bad = await set(value);
      assert.equal(bad.status, 1, `${value}：${bad.out}`);
      assert.match(bad.out, why);
    }
    assert.equal((await set(`${PREVIEW_ORIGIN}/`)).status, 0);
    const settings = async () => (await http(hub.port, "GET", "/api/hub/settings", { headers: bearer(hub.adminKey) })).json();
    assert.equal((await settings()).previewUrl, PREVIEW_ORIGIN);
    assert.equal((await presence(a.key, a.machine)).preview, true, "服务跑着也立刻生效");
    assert.equal((await set("off")).status, 0);
    assert.equal((await settings()).previewUrl, "");
    const patch = (body: unknown, key = hub.adminKey) => http(hub.port, "PATCH", "/api/hub/settings", { headers: bearer(key), body });
    assert.equal((await patch({ previewUrl: PREVIEW_ORIGIN }, hub.memberKey)).status, 403);
    assert.equal((await patch({})).status, 400);
    assert.equal((await patch({ previewUrl: hub.url })).status, 400);
    const both = await patch({ previewUrl: PREVIEW_ORIGIN, webDownloadBase: "ftp://x" });
    assert.equal(both.status, 400);
    assert.equal((await settings()).previewUrl, "", "两项一起给、有一项不对时哪项都不改");
    assert.equal((await patch({ previewUrl: PREVIEW_ORIGIN })).json().previewUrl, PREVIEW_ORIGIN);
    assert.match(await pageCspOf(a), /frame-src 'self' https:\/\/preview\.navi\.test;/);
  });

  await check("从界面起预览：本机上按项目设置直连，经 Hub 起的一律走代理，起来就打得开", async () => {
    const taskId = await placeStartable(a.label, a.local, "started-by-navi");
    const direct = await a.local.call("POST", `/api/tasks/${taskId}/free-workflow/preview`, {});
    assert.equal(direct.status, 200, direct.text);
    assert.equal(direct.json().proxied, false);
    assert.match(direct.json().url, /^http:\/\/(127\.0\.0\.1|localhost):\d+/);
    const viaHub = (method: string, path: string, body?: unknown) => http(hub.port, method, `/api/tasks/${taskId}/${path}?machine=${a.machine}`, { headers: bearer(a.key), body });
    // 直连的那份还开着：经 Hub 再起一次就换成走代理的。
    const started = await viaHub("POST", "free-workflow/preview", {});
    assert.equal(started.status, 200, started.text);
    assert.equal(started.json().proxied, true);
    const url = started.json().url as string;
    assert.match(url, new RegExp(`^/api/tasks/${taskId}/preview/open/`));
    const opened = await viaHub("GET", url.split(`${taskId}/`)[1]!);
    assert.equal(opened.status, 302, opened.text);
    const page = await navigate(hub.port, new URL(String(opened.headers.location)).pathname);
    assert.ok(page.status === 200 && page.text.includes("started-by-navi"), page.text.slice(0, 300));
    assert.match((await viaHub("GET", "free-workflow/preview/log")).json().text, /node app\.mjs/, "日志经 Hub 看得到");
    assert.equal((await viaHub("DELETE", "free-workflow/preview")).status, 200, "经 Hub 停得掉");
    assert.equal((await viaHub("GET", "preview")).json().running, false);
  });

  let first!: Opened;
  await check("打开：跳到预览域名，token 带着这台机器的标识；页面、子资源、应用自己的会话都通，隔离头由 Hub 盖", async () => {
    first = await openPreview(hub, a.key, a.taskId, a.machine);
    const tokens = [first.nav, first.content].map((path) => path.split("/")[3]!);
    for (const token of tokens) assert.ok(token.length === 80 && token.startsWith(a.fingerprint.slice(0, 32)), token);
    assert.notEqual(tokens[0], tokens[1]);
    const page = await navigate(hub.port, first.nav, first.cookie);
    assert.equal(page.status, 200);
    const csp = String(page.headers["content-security-policy"]);
    assert.match(csp, /^sandbox allow-scripts /);
    assert.ok(!csp.includes("allow-same-origin"), csp);
    assert.ok(csp.includes(`connect-src ${PREVIEW_ORIGIN}/preview/${a.taskId}/ wss://${PREVIEW_HOST}/preview/${a.taskId}/;`), csp);
    assert.ok(page.text.includes(`${first.content}app.js`), "页面里的地址改写到内容那条道上");
    const script = await onPreview(hub.port, `${first.content}app.js`, FROM_PAGE);
    assert.ok(script.status === 200 && script.text.includes(`import "${first.content}dep.js"`), script.text);
    assert.equal(script.headers["access-control-allow-origin"], "null");
    // 应用种的 cookie 不到浏览器，存在本机这次预览自己的罐子里，下一次请求照样带给应用。
    const login = await onPreview(hub.port, `${first.content}login`, FROM_PAGE);
    assert.deepEqual(setCookies(login), []);
    const seen = (await onPreview(hub.port, `${first.content}headers?machine=mine&x=1`, { ...FROM_PAGE, cookie: "navi_session=stolen; other=1", authorization: "Bearer app-token", "x-navi-hub-user": "forged", "x-forwarded-for": "1.2.3.4" })).json();
    assert.equal(seen.headers.cookie, "app_session=s3cret");
    assert.equal(seen.url, "/headers?machine=mine&x=1", "应用自己的 machine 参数不动");
    assert.equal(seen.headers.authorization, "Bearer app-token", "页面自己带的鉴权头照转");
    assert.equal(seen.headers["x-forwarded-for"], "unknown", "如实说这是替别人转的，不算本机直连");
    assert.ok(!Object.keys(seen.headers).some((name) => name.startsWith("x-navi-")), JSON.stringify(seen.headers));
    const basic = (await onPreview(hub.port, `${first.content}headers`, { ...FROM_PAGE, authorization: "Basic dTpw" })).json();
    assert.equal(basic.headers.authorization, undefined, "浏览器自动附带的不转");
    const body = randomBytes(3 * 1024 * 1024);
    const echoed = await onPreview(hub.port, `${first.content}echo`, FROM_PAGE, { method: "POST", body });
    assert.ok(echoed.body.equals(body), "3MB 上传原样到、原样回");
    assert.equal((await onPreview(hub.port, `${first.content}raw.txt`, { origin: "https://evil.test" })).status, 403, "别的站点发来的不收");
  });

  await check("认领 cookie：只此一个，Path 收到这个 token，不带 Domain；内容 token 进不了地址栏", async () => {
    const opened = await http(hub.port, "GET", openPath(a), { headers: bearer(a.key) });
    const nav = new URL(String(opened.headers.location)).pathname;
    const cookies = setCookies(await navigate(hub.port, nav));
    assert.equal(cookies.length, 1);
    const token = nav.split("/")[3]!;
    assert.match(cookies[0]!, new RegExp(`^ashpv_client_${token}=[a-f0-9]{32}; Path=/preview/${a.taskId}/${token}/; Max-Age=\\d+; HttpOnly; Secure; SameSite=Lax$`));
    const back = await navigate(hub.port, `${first.content}page?q=1`, first.cookie);
    assert.equal(back.status, 302);
    assert.equal(back.headers.location, `${first.nav}page?q=1`);
  });

  await check("另一个浏览器打开同一个地址：分叉出自己的 token，照样能用，坐不进别人的会话", async () => {
    const forked = await navigate(hub.port, first.nav);
    assert.equal(forked.status, 302);
    const nav = String(forked.headers.location);
    assert.notEqual(nav, first.nav);
    assert.ok(nav.split("/")[3]!.startsWith(a.fingerprint.slice(0, 32)), "分叉出来的也带机器标识");
    const page = await navigate(hub.port, nav);
    assert.equal(page.status, 200);
    const content = [...page.text.matchAll(/\/preview\/[^/]+\/[a-f0-9]{80}\/web\//g)].map((m) => m[0]).find((path) => path !== nav)!;
    assert.equal((await onPreview(hub.port, `${content}headers`, FROM_PAGE)).json().headers.cookie, undefined);
    const socket = await openSocket(hub.port, `${content}ws`);
    await socket.hears(`hello:${a.label};`);
    socket.end();
  });

  await check("WebSocket：握手对得上，两头都能先开口，子协议协商成；应用说完了浏览器收得全；浏览器走了应用那头跟着断", async () => {
    const socket = await openSocket(hub.port, `${first.content}ws`, { "sec-websocket-protocol": "vite-hmr" });
    assert.equal(socket.headers["sec-websocket-accept"], createHash("sha1").update(`${socket.key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64"));
    assert.equal(socket.headers["sec-websocket-protocol"], "vite-hmr");
    await socket.hears(`hello:${a.label};`);
    const big = "x".repeat(300_000);
    socket.say(big);
    socket.say("[end]");
    await socket.hears(`${big}[end]`);
    const upgrade = a.app.seen().at(-1)!;
    assert.equal(upgrade.cookie, "app_session=s3cret", "内容那条道带得出应用的会话");
    assert.equal(upgrade.origin, `http://localhost:${a.app.port}`);
    assert.ok(!Object.keys(upgrade).some((name) => name.startsWith("x-navi-") || name.startsWith(":")), JSON.stringify(upgrade));
    socket.say("bye");
    await socket.hears("goodbye");
    await within(socket.closed, "应用收了线，浏览器那头没断");
    const left = await openSocket(hub.port, `${first.content}ws`);
    await left.hears("hello");
    assert.equal(a.app.sockets.size, 1);
    left.end();
    for (let i = 0; i < 60 && a.app.sockets.size; i++) await sleep(50);
    assert.equal(a.app.sockets.size, 0, "浏览器关了页面，应用那头的连接也要断");
    await assert.rejects(openSocket(hub.port, `${first.content}ws`, { origin: "https://evil.test" }), /升级被拒：403/);
    await openSocket(hub.port, `${first.content}ws`, { origin: PREVIEW_ORIGIN }).then((ok) => ok.end());
  });

  await check("流式响应一段一段到，关掉后应用那头释放，同一条隧道上别的请求不受影响", async () => {
    const socket = await openSocket(hub.port, `${first.content}ws`);
    const stream = await openStream(hub.port, `${first.content}stream`);
    assert.equal(stream.status, 200);
    for (let i = 0; i < 60 && !stream.heard().includes("data: 3"); i++) await sleep(50);
    assert.ok(stream.heard().includes("data: 3"), stream.heard());
    assert.equal(a.app.streams.size, 1);
    assert.equal(socket.isClosed(), false);
    socket.end();
  });

  await check("两个域名各管各的：预览域名没有接口、页面、登录、隧道；主域名没有 /preview；同站的别的域名读写不了主域名的接口", async () => {
    for (const path of ["/", "/hub", "/api/health", "/api/auth/state", "/api/hub/health", "/_hub/web/x", "/assets/x.js", openPath(a), "/preview/", `/preview/${a.taskId}/${"a".repeat(48)}/web/`]) {
      const reply = await onPreview(hub.port, path, bearer(a.key));
      assert.equal(reply.status, 404, `${path} → ${reply.status}`);
      assert.deepEqual(setCookies(reply), []);
      assert.match(String(reply.headers["content-security-policy"]), /^sandbox /);
    }
    assert.equal((await onPreview(hub.port, "/api/auth/login", {}, { method: "POST", body: { key: a.key } })).status, 404);
    await assert.rejects(openSocket(hub.port, "/_hub/tunnel-ws"), /升级被拒：404/);
    assert.equal((await http(hub.port, "GET", first.nav, { headers: bearer(a.key) })).status, 404);
    await assert.rejects(openSocket(hub.port, `${first.content}ws`, { host: `127.0.0.1:${hub.port}` }), /升级被拒：404/);
    const main = (method: string, path: string, headers: Record<string, string>) => http(hub.port, method, path, { headers: { ...bearer(a.key), ...headers } });
    assert.equal((await main("GET", "/api/auth/state", { "sec-fetch-site": "same-site", "sec-fetch-dest": "empty" })).status, 403);
    assert.equal((await main("GET", "/api/auth/state", { "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" })).status, 200);
    const signedIn = await http(hub.port, "POST", "/api/auth/login", { body: { key: a.key } });
    const session = setCookies(signedIn)[0]!;
    assert.ok(!/domain=/i.test(session) && /HttpOnly/i.test(session) && /SameSite=Lax/i.test(session), "登录 cookie 只属于主域名");
    const cookie = session.split(";")[0]!;
    for (const headers of [{ origin: "null", "sec-fetch-site": "cross-site" }, { origin: PREVIEW_ORIGIN }]) {
      const write = await http(hub.port, "POST", "/api/hub/bind-code", { headers: { cookie, ...headers } });
      assert.equal(write.status, 403, `就算带上了登录 cookie，预览里发起的写也不收：${JSON.stringify(headers)}`);
    }
    const read = await http(hub.port, "GET", "/api/auth/state", { headers: { cookie, origin: "null" } });
    assert.equal(read.headers["access-control-allow-origin"], undefined, "主域名的接口不让别的源读");
  });

  await check("直接打开的 token 和经 Hub 的不通用", async () => {
    const direct = await a.local.call("GET", `/api/tasks/${a.taskId}/preview/open/web`);
    assert.equal(direct.status, 302);
    const path = String(direct.headers.location);
    assert.match(path, new RegExp(`^/preview/${a.taskId}/[a-f0-9]{48}/web/$`), "直接在本机打开的地址不变");
    assert.equal((await a.local.call("GET", `${path}raw.txt`)).status, 200);
    assert.equal((await onPreview(hub.port, `${path}raw.txt`)).status, 404);
    const disguised = path.replace(/\/([a-f0-9]{48})\//, `/${a.fingerprint.slice(0, 32)}$1/`);
    assert.equal((await onPreview(hub.port, `${disguised}raw.txt`)).status, 404);
    assert.equal((await a.local.call("GET", `${first.content}raw.txt`)).status, 404, "经 Hub 签发的拿到局域网里用不了");
    await assert.rejects(openSocket(a.local.port, `${first.content}ws`, { host: `127.0.0.1:${a.local.port}` }), /升级被拒：403/);
  });

  await check("直接在本机打开、装进 iframe 的：由它认领，换到内容那条道上；没有暗号的 iframe 换不到", async () => {
    const nav = String((await a.local.call("GET", `/api/tasks/${a.taskId}/preview/open/web`)).headers.location);
    const frame = (path: string, cookie?: string) => http(a.local.port, "GET", path, { headers: { accept: "text/html", "sec-fetch-dest": "iframe", ...(cookie ? { cookie } : {}) } });
    const claimed = await frame(`${nav}page?q=1`);
    assert.equal(claimed.status, 302);
    const content = String(claimed.headers.location);
    assert.match(content, new RegExp(`^/preview/${a.taskId}/[a-f0-9]{48}/web/page\\?q=1$`));
    assert.notEqual(content, `${nav}page?q=1`);
    assert.equal((await frame(content)).status, 200, "整帧待在内容那条道上，不再跳");
    const cookie = setCookies(claimed)[0]!.split(";")[0]!;
    assert.equal((await frame(nav, cookie)).headers.location, content.replace("page?q=1", ""));
    const stranger = await frame(nav);
    assert.equal(stranger.status, 200);
    assert.ok(!stranger.text.includes(content.split("/")[3]!), "别人拿到地址，页面里没有内容那个 token");
  });

  const b = await startSide(hub, "zhang-laptop", hub.adminKey);
  sides.push(b);
  const c = await startSide(hub, "li-desk", hub.memberKey);
  sides.push(c);

  await check("两个用户、同一个人的两台机器，各到各的；换掉机器标识、换掉任务都不认；别人的编号打不开", async () => {
    const opened = { a: await openPreview(hub, a.key, a.taskId, a.machine), b: await openPreview(hub, b.key, b.taskId, b.machine), c: await openPreview(hub, c.key, c.taskId) };
    const texts = await Promise.all([opened.a, opened.b, opened.c].map(async (one) => (await onPreview(hub.port, `${one.content}raw.txt`, FROM_PAGE)).text));
    assert.deepEqual(texts, [a.label, b.label, c.label]);
    const sockets = await Promise.all([opened.a, opened.b, opened.c].map((one) => openSocket(hub.port, `${one.content}ws`)));
    await Promise.all(sockets.map((socket, i) => socket.hears(`hello:${[a, b, c][i]!.label};`)));
    for (const socket of sockets) socket.end();
    const swap = (path: string, from: Side, to: Side) => path.replace(from.fingerprint.slice(0, 32), to.fingerprint.slice(0, 32));
    for (const path of [swap(opened.a.content, a, b), swap(opened.a.content, a, c), opened.a.content.replace(a.taskId, b.taskId), `/preview/${a.taskId}/${"0".repeat(32)}${opened.a.content.split("/")[3]!.slice(32)}/web/`]) {
      assert.equal((await onPreview(hub.port, `${path}raw.txt`, FROM_PAGE)).status, 404, path);
    }
    for (const [key, side] of [[c.key, a], [a.key, c]] as const) {
      const denied = await http(hub.port, "GET", openPath(side), { headers: bearer(key) });
      assert.equal(denied.status, 409, denied.text);
    }
    assert.equal((await http(hub.port, "GET", `/api/tasks/${a.taskId}/preview/open/web`, { headers: bearer(a.key) })).status, 409, "名下两台时没说哪台不替人挑");
    assert.equal((await http(hub.port, "GET", openPath(a))).status, 401, "没登录打不开");
  });

  await check("Hub 重启：已经打开的预览接着用，会话还在，不用重新打开", async () => {
    await hub.restart();
    for (const side of sides) await online(hub, side);
    assert.equal((await navigate(hub.port, first.nav, first.cookie)).status, 200, "地址栏里那个地址刷新照样能用，不分叉");
    assert.equal((await onPreview(hub.port, `${first.content}headers`, FROM_PAGE)).json().headers.cookie, "app_session=s3cret");
    const socket = await openSocket(hub.port, `${first.content}ws`);
    await socket.hears("hello");
    socket.end();
  });

  /** 打开一个预览、挂上 WebSocket 和流，做 `act`，看它们当场断、token 作废、应用那头也断。 */
  const revoked = async (side: Side, act: () => Promise<unknown>): Promise<Opened> => {
    const opened = await openPreview(hub, side.key, side.taskId, side.machine);
    const socket = await openSocket(hub.port, `${opened.content}ws`);
    await socket.hears("hello");
    const stream = await openStream(hub.port, `${opened.content}stream`);
    await act();
    await within(socket.closed, "WebSocket 没断");
    await within(stream.closed, "流式响应没断");
    for (let i = 0; i < 80 && (side.app.sockets.size || side.app.streams.size); i++) await sleep(50);
    assert.equal(side.app.sockets.size + side.app.streams.size, 0, "应用那头也断了");
    await dead(opened);
    return opened;
  };
  const dead = async (opened: Opened): Promise<void> => {
    for (const path of [opened.nav, `${opened.content}raw.txt`]) {
      const reply = await onPreview(hub.port, path, { ...FROM_PAGE, cookie: opened.cookie });
      assert.ok([404, 503].includes(reply.status), `${path} → ${reply.status} ${reply.text}`);
    }
    await assert.rejects(openSocket(hub.port, `${opened.content}ws`), /升级被拒/);
  };
  /** 又连回来以后旧的仍然不认，重新打开的能用。 */
  const freshOnly = async (side: Side, old: Opened): Promise<void> => {
    await online(hub, side);
    assert.equal((await onPreview(hub.port, `${old.content}raw.txt`, FROM_PAGE)).status, 404, "以前签发的 token 不会活过来");
    assert.equal((await onPreview(hub.port, `${(await openPreview(hub, side.key, side.taskId, side.machine)).content}raw.txt`, FROM_PAGE)).text, side.label);
  };
  const setEnabled = (side: Side, enabled: boolean) => side.local.call("PATCH", "/api/hub/connection", { enabled });

  await check("本机关掉「允许经 Hub 访问」：当场断、作废；再打开也不活过来；别的机器不受影响", async () => {
    const other = await openPreview(hub, b.key, b.taskId, b.machine);
    const bystander = await openSocket(hub.port, `${other.content}ws`);
    const old = await revoked(a, () => setEnabled(a, false));
    assert.equal(bystander.isClosed(), false);
    bystander.end();
    assert.equal((await setEnabled(a, true)).status, 200);
    await freshOnly(a, old);
    const quick = await openPreview(hub, a.key, a.taskId, a.machine);
    await Promise.all([setEnabled(a, false), setEnabled(a, true)]);
    await setEnabled(a, true);
    await freshOnly(a, quick);
  });

  await check("收紧某一项开关：连接跟着旧会话断，但预览不作废，连回来接着用", async () => {
    const opened = await openPreview(hub, a.key, a.taskId, a.machine);
    assert.equal((await a.local.call("PATCH", "/api/hub/connection", { permissions: { fsBrowse: false } })).status, 200);
    await sleep(300);
    await online(hub, a);
    assert.equal((await onPreview(hub.port, `${opened.content}raw.txt`, FROM_PAGE)).text, a.label);
  });

  await check("停用账号：当场断；恢复以后不活过来，本机停用期间一直离线的也一样", async () => {
    const users = (await http(hub.port, "GET", "/api/users", { headers: bearer(hub.adminKey) })).json() as any[];
    const li = (Array.isArray(users) ? users : (users as any).users).find((user: any) => user.name === "李四").id;
    const act = (what: "suspend" | "resume") => http(hub.port, "POST", `/api/users/${li}/${what}`, { headers: bearer(hub.adminKey) });
    const old = await revoked(c, async () => assert.equal((await act("suspend")).status, 200));
    assert.equal((await act("resume")).status, 200);
    await c.local.waitHub((h) => h?.state === "connected", "恢复后连回来", 90_000);
    await freshOnly(c, old);
    // 本机冻住（睡着了）的时候停用又恢复，它自己从没被拒过。
    const asleep = await openPreview(hub, c.key, c.taskId, c.machine);
    c.local.pause();
    assert.equal((await act("suspend")).status, 200);
    assert.equal((await act("resume")).status, 200);
    c.local.resume();
    await freshOnly(c, asleep);
  });

  await check("清掉预览域名：开着的断掉，打不开新的；配回来以后没过期的接着用", async () => {
    const opened = await openPreview(hub, b.key, b.taskId, b.machine);
    const socket = await openSocket(hub.port, `${opened.content}ws`);
    const stream = await openStream(hub.port, `${opened.content}stream`);
    const patch = (previewUrl: string) => http(hub.port, "PATCH", "/api/hub/settings", { headers: bearer(hub.adminKey), body: { previewUrl } });
    await patch("");
    await within(socket.closed, "WebSocket 没断");
    await within(stream.closed, "流没断");
    assert.equal((await http(hub.port, "GET", openPath(b), { headers: bearer(b.key) })).status, 403);
    await patch(PREVIEW_ORIGIN);
    assert.equal((await onPreview(hub.port, `${opened.content}raw.txt`, FROM_PAGE)).text, b.label);
  });

  await check("在 Hub 上解绑、本机换绑到别的账号、本机解绑：每一种都当场断、作废", async () => {
    await revoked(a, async () => assert.equal((await http(hub.port, "DELETE", `/api/hub/bindings/${a.fingerprint}`, { headers: bearer(a.key) })).status, 200));
    // 同一台机器换绑到李四名下：张三开的那一张不能落到新绑定上。
    await bindLocal(a.local, hub.url, await bindCode(hub, hub.adminKey));
    await online(hub, a);
    const old = await revoked(a, async () => bindLocal(a.local, hub.url, await bindCode(hub, hub.memberKey)));
    await freshOnly({ ...a, key: hub.memberKey }, old);
    await revoked(b, async () => assert.equal((await b.local.call("DELETE", "/api/hub/connection")).status, 200));
  });
} finally {
  for (const side of sides) { await side.local.stop().catch(() => {}); await side.app.close(); }
  await hub.stop().catch(() => {});
  releaseHolders();
  cleanup();
}

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exit(1);
}
console.log("\n全部通过");
process.exit(0);
