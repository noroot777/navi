// 用 POST 开出来的页面（server/src/preview-proxy-posted.ts，docs/hub.md 13.5），真浏览器，三种来路各走一遍：经 Hub、
// 在本机打开、从局域网打开（明文，收不到 `Sec-Fetch-*`）。场子见 hub-preview-browser-kit.ts。
//
// 内容 token 是会话的钥匙，表单的地址里写的就是它。每一种写法提交完都要：地址栏里不是它；拿地址栏里的地址，没有 cookie 的
// 另一个浏览器读不到登录会话；应用只收到一次；还登录着，刷新也是，刷新不再提交。
//
// 一份预览有几个服务时，它们共用一张凭证：点到、提交到起不来的那个，地址栏里也不能留下还在跑的那个的钥匙。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { BrowserContext, Frame, Page } from "playwright-core";
import { onStage, type Entrance } from "./hub-preview-browser-kit.js";
import type { Sibling } from "./hub-preview-kit.js";
import { freePort } from "./hub-test-kit.js";

/** 用不了的服务，三种：没起来的、记录里写着在跑而进程没了的、进程在而端口连不上的。 */
const down: Sibling[] = [
  { id: "failed", port: await freePort(), status: "failed" },
  { id: "gone", port: await freePort(), status: "ready", gone: true },
  { id: "stuck", port: await freePort(), status: "ready" },
];

/** 每个地址收到过几次 POST，和最后一次的正文。 */
const posts = new Map<string, { times: number; body: string }>();

const page = (path: string, method: string, who: string) => `<!doctype html><html><head><title>${path}</title><script>window.seenAtBoot = location.href</script></head><body>
<h1 id="shown">${method} ${path}</h1><p id="who">${who}</p><a id="link" href="/linked">跳转</a>${down.map(({ id, port }) => `
<a id="to-${id}" href="http://127.0.0.1:${port}/dashboard">${id}</a><form id="post-${id}" method="post" action="http://127.0.0.1:${port}/submit"><button>${id}</button></form>`).join("")}</body></html>`;
const app = createServer((req, res) => {
  const { pathname: path, search } = new URL(req.url!, "http://app");
  const who = req.headers.cookie ?? "没登录";
  if (path === "/login") { res.writeHead(200, { "set-cookie": "demo=yes; Path=/; HttpOnly" }); return void res.end("ok"); }
  if (path === "/who") return void res.end(who);
  const html = (status = 200) => { res.writeHead(status, { "content-type": "text/html; charset=utf-8" }); res.end(page(path + search, req.method!, who)); };
  if (req.method !== "POST") return html();
  const chunks: Buffer[] = [];
  req.on("data", (chunk) => chunks.push(chunk)).on("end", () => {
    posts.set(path, { times: (posts.get(path)?.times ?? 0) + 1, body: Buffer.concat(chunks).toString() });
    if (path === "/invalid") return html(422);
    if (path === "/broken") return html(500);
    if (path === "/json") { res.writeHead(200, { "content-type": "application/json" }); return void res.end(JSON.stringify({ shown: "POST /json", who })); }
    if (path === "/slow") {
      // 边出边给：扣着的时候不能等它说完，取走以后也不能断。
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.write(`POST /slow ${who} `);
      return void setTimeout(() => res.end("说完了"), 1_500);
    }
    if (path === "/dies") return void req.socket.destroy();
    if (path === "/moved") { res.writeHead(303, { location: "/landed" }); return void res.end(); }
    html();
  });
});

const tokenOf = (address: string) => new URL(address).pathname.split("/")[3]!;
type Way = { path: string; enctype?: string; blank?: boolean; relative?: boolean; script?: boolean; stop?: boolean; shadow?: boolean; text?: string };

/**
 * 在这一页里拼一个表单交出去。地址照写在 HTML 里的那种来（代理改写成页面内容里那条道，跟着 #link 走）；`relative` 写相对
 * 地址，`script` 由脚本现填、用 `form.submit()` 交（不触发 submit 事件），这两种代理改不到。`stop` = 应用不让 submit 事件
 * 冒泡，`shadow` = 表单在 Shadow DOM 里。
 */
const submit = (where: Page | Frame, way: Way): Promise<void> => where.evaluate(({ path, enctype, blank, relative, script, stop, shadow }) => {
  const form = document.createElement("form");
  form.method = "post";
  const written = document.querySelector<HTMLAnchorElement>("#link")!.href.replace(/linked$/, path.slice(1));
  form.setAttribute("action", relative ? path.slice(1) : script ? path : written);
  if (enctype) form.enctype = enctype;
  if (blank) form.target = "_blank";
  const field = document.createElement("input");
  [field.name, field.value] = ["said", "你好"];
  form.append(field, document.createElement("button"));
  if (stop) form.addEventListener("submit", (event) => event.stopPropagation());
  if (shadow) {
    const host = document.createElement("div");
    host.attachShadow({ mode: "open" }).append(form);
    document.body.append(host);
  } else document.body.append(form);
  setTimeout(() => (script ? form.submit() : form.querySelector("button")!.click()));
}, way);

await onStage(app, async ({ hub, localhost, lan, person, local }) => {
  const shows = async (where: Page | Frame, text: string): Promise<void> => {
    await where.waitForFunction((want) => document.body?.innerText.includes(want), text, { timeout: 10_000 })
      .catch(async () => assert.fail(`没等到「${text}」，停在 ${where.url()}：${(await where.content()).slice(-300)}`));
  };
  const who = (where: Page | Frame) => where.evaluate(async () => (await fetch("/who")).text());

  /** 没有任何 cookie 的另一个浏览器，拿着这个地址：绕开导航直接读接口，和正经打开，都读不到登录会话。 */
  async function keepsOut(address: string, what: string): Promise<void> {
    const stranger = await person(false);
    const [, , task, token] = new URL(address).pathname.split("/");
    const api = new URL(`/preview/${task}/${token}/web/who`, address).href;
    for (const headers of [{ accept: "application/json" }, { accept: "*/*", origin: "null" }] as Record<string, string>[]) {
      const got = await stranger.request.get(api, { headers }).catch((error: Error) => error.message);
      if (typeof got !== "string") assert.equal(await got.text(), "没登录", `${what}：别的浏览器拿地址栏里的地址读到了登录会话`);
    }
    const window = await stranger.newPage();
    await window.goto(address);
    assert.ok(!(await window.content()).includes("demo=yes"), `${what}：别的浏览器打开地址栏里的地址，坐进了会话`);
    await stranger.close();
  }

  async function topLevel(from: Entrance, me: BrowserContext): Promise<void> {
    const home = await me.newPage();
    await home.goto(await from.top());
    await shows(home, "GET /");
    const nav = tokenOf(home.url());
    await home.evaluate(() => fetch("/login"));
    assert.equal(await who(home), "demo=yes");
    const address = home.url();
    const content = tokenOf(await home.evaluate(() => document.querySelector<HTMLAnchorElement>("#link")!.href));
    assert.notEqual(content, nav, "这一页没认领，下面全白测");

    const ways: Way[] = [
      { path: "/plain" }, { path: "/invalid" }, { path: "/broken" }, { path: "/upload", enctype: "multipart/form-data" }, { path: "/tab", blank: true },
      { path: "/relative", relative: true }, { path: "/scripted", script: true }, { path: "/stopped", relative: true, stop: true }, { path: "/shadow", relative: true, shadow: true }, { path: "/query?a=1&b=2" }, { path: "/json" },
      { path: "/slow", text: "说完了" }, { path: "/dies", text: "预览服务无法连接" }, { path: "/moved", text: "GET /landed" },
    ];
    for (const way of ways) {
      const what = `${from.name} ${way.path}`;
      posts.clear();
      await home.goto(address);
      await shows(home, "GET /");
      const popup = way.blank ? home.waitForEvent("popup") : null;
      await submit(home, way);
      const shown = popup ? await popup : home;
      await shows(shown, way.text ?? `POST ${way.path}`);
      await shown.waitForLoadState();
      const { times, body } = posts.get(way.path.split("?")[0]!)!;
      assert.equal(times, 1, `${what}：应用收到了 ${times} 次提交`);
      assert.ok(body.includes(way.enctype ? "你好" : encodeURIComponent("你好")), `${what}：正文没原样到`);
      assert.equal(tokenOf(shown.url()), nav, `${what}：地址栏里留着的不是地址栏那个 token`);
      assert.ok(!shown.url().includes(content), what);
      const isHtml = !way.text && way.path !== "/json";
      if (isHtml) {
        assert.equal(await shown.textContent("#who"), "demo=yes", `${what}：提交的时候没带上登录会话`);
        assert.equal(await shown.evaluate(() => location.href.split("/web")[1]), way.path, `${what}：地址没收拾干净`);
        assert.equal(await shown.evaluate(() => (window as unknown as { seenAtBoot: string }).seenAtBoot.split("/web")[1]), way.path, `${what}：应用看见了取应答的票`);
        assert.equal(await who(shown), "demo=yes", `${what}：提交以后会话没了`);
      } else if (way.path === "/json" || way.path === "/slow") await shows(shown, "demo=yes");
      await keepsOut(shown.url(), what);
      await shown.reload();
      await shows(shown, way.path === "/moved" ? "GET /landed" : `GET ${way.path}`);
      assert.equal(await shown.textContent("#who"), "demo=yes", `${what}：刷新以后会话没了`);
      assert.equal(tokenOf(shown.url()), nav, `${what}：刷新以后地址变了`);
      assert.equal(posts.get(way.path.split("?")[0]!)!.times, 1, `${what}：刷新又提交了一次`);
      if (popup) await shown.close();
    }
    await home.goto(address);
    await home.evaluate(() => {
      const form = document.createElement("form");
      form.innerHTML = `<input name="q" value="1"><button formaction="/searched">搜</button>`;
      document.body.append(form);
      setTimeout(() => form.querySelector("button")!.click());
    });
    await shows(home, "GET /searched?q=1");
    assert.equal(tokenOf(home.url()), nav);

    for (const { id } of down) for (const kind of ["to", "post"] as const) {
      const what = `${from.name} ${kind === "to" ? "点到" : "提交到"}用不了的服务（${id}）`;
      await home.goto(address);
      await shows(home, "GET /");
      const way = home.locator(`#${kind}-${id}`);
      const target = await way.evaluate((el) => (el as HTMLAnchorElement).href || (el as unknown as HTMLFormElement).action);
      assert.ok(target.includes(`/${content}/${id}/`), `${what}：地址没改写到这份预览里，白测`);
      await (kind === "to" ? way : way.locator("button")).click();
      await shows(home, id === "stuck" ? "预览服务无法连接" : "预览不存在");
      assert.equal(tokenOf(home.url()), nav, `${what}：钥匙进了地址栏`);
      await keepsOut(home.url(), what);
    }
    // 连服务都没写的地址，照样写着钥匙。
    await home.evaluate((to) => { location.href = to; }, new URL(address).origin + new URL(address).pathname.split("/").slice(0, 3).join("/") + `/${content}/`);
    await shows(home, "预览不存在");
    assert.ok(!home.url().includes(content), `${from.name}：没写服务的地址，钥匙留在了地址栏`);
    console.log(`  ✓ ${from.name}：一份预览里有服务用不了，点过去、提交过去，地址栏里都不是钥匙`);
    console.log(`  ✓ ${from.name}：顶层页面 ${ways.length} 种提交，地址栏里都不是钥匙，只提交一次，刷新还登录着`);
  }

  /** `sticky`：这种来路上，内嵌的预览刷新以后会话还在不在（明文局域网认不出 iframe，本来就不在）。 */
  async function embedded(from: Entrance, me: BrowserContext, sticky: boolean): Promise<void> {
    const workspace = await me.newPage();
    await workspace.goto(await from.parent());
    const frame = workspace.frame({ name: "preview" })!;
    await shows(frame, "GET /");
    await frame.evaluate(() => fetch("/login"));
    posts.clear();
    await submit(frame, { path: "/inside" });
    await shows(frame, "POST /inside");
    assert.equal(await frame.textContent("#who"), "demo=yes", `${from.name}：内嵌的预览里提交，没带上登录会话`);
    assert.equal(await who(frame), "demo=yes", `${from.name}：内嵌的预览里提交以后，会话没了`);
    assert.equal(posts.get("/inside")!.times, 1);

    const [popup] = await Promise.all([workspace.waitForEvent("popup"), submit(frame, { path: "/out", blank: true })]);
    await shows(popup, "POST /out");
    assert.equal(await popup.textContent("#who"), "demo=yes");
    assert.equal(posts.get("/out")!.times, 1);
    const key = tokenOf(await popup.evaluate(() => document.querySelector<HTMLAnchorElement>("#link")!.href));
    assert.notEqual(tokenOf(popup.url()), key, `${from.name}：从内嵌的预览里提交到新窗口，钥匙进了地址栏`);
    await keepsOut(popup.url(), `${from.name} 从内嵌的预览里提交到新窗口`);
    await popup.reload();
    await shows(popup, "GET /out");
    assert.equal(await popup.textContent("#who"), "demo=yes", `${from.name}：弹出的窗口刷新以后会话没了`);

    await frame.evaluate(() => history.replaceState(null, "", "/renamed"));
    await Promise.all([workspace.waitForEvent("framenavigated"), frame.evaluate(() => { setTimeout(() => location.reload()); })]);
    await shows(frame, "GET /renamed");
    assert.equal(await who(frame), sticky ? "demo=yes" : "没登录", `${from.name}：提交、改地址、再刷新以后`);
    assert.equal(posts.get("/inside")!.times, 1);
    console.log(`  ✓ ${from.name}：内嵌的预览里提交、弹到新窗口${sticky ? "、改地址后刷新，都还登录着" : "，都还登录着"}`);
  }

  for (const from of [hub, localhost, lan]) {
    const me = await person(from === hub);
    await topLevel(from, me);
    await embedded(from, me, from !== lan);
    await me.close();
  }

  // 那台电脑掉线了：Hub 自己回一页，没有本机替它换掉地址里的 token。
  const me = await person(true);
  const windows = [await me.newPage(), await me.newPage(), await me.newPage()] as const;
  const [submitting, clicking, staying] = windows;
  for (const window of windows) { await window.goto(await hub.top()); await shows(window, "GET /"); }
  await local.stop();
  await submit(submitting, { path: "/plain" });
  await clicking.click("#link");
  for (const window of [submitting, clicking]) {
    await shows(window, "从任务里重新打开预览");
    assert.equal(window.url(), `${hub.origin}/offline`, "掉线时地址栏里留着凭证");
  }
  const address = staying.url();
  await staying.reload();
  await shows(staying, "等它连回来再刷新");
  assert.equal(staying.url(), address, "只是掉线时刷新，地址要留着，连回来再刷新就好");
  console.log("  ✓ 掉线时提交、点链接，地址栏里不留凭证；刷新的地址留着");
  console.log("✓ hub-preview-posted");
}, down);
process.exit(0);
