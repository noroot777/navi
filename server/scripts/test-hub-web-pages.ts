// Hub 发页面与前端版本对齐（docs/hub.md 3.4、5.2–5.5），原型 hub/proto/test/checks.mjs 里版本对齐那几组
// （dev-missing、dev-present、upgrade-fetch、fetch-fails、custom-same-version）改成针对正式实现：真 Hub + 假本机。
//
//   · 按版本发页面：发的是本机此刻报的那一份；no-cache + ETag/304；CSP 只放 index.html 里那几段内联脚本的
//     hash；凭据从本机页面文档上抬下来盖进去、每次一份，按属性转义；本机文档里的脚本一个字不到浏览器；
//   · 导入：`navi hub import-web` 收签名包、拒未签名（除非 --allow-unsigned）和被改过的；`/api/hub/web-builds`
//     只认管理员个人密钥，成员 403、只带 cookie 401，被拒的一个字节都不落盘；
//   · 开发版缺页面：管理员和成员看到的话不一样；传上去之后本机被告知「Hub 上有你这份前端了」，页面换成它；
//   · 本机升级（不重启、只换前端）：Hub 从发布地址下载，先「正在准备」后发新版，只下载一次，旧版本的资源照样发；
//   · 下载失败：如实说，给出离线导入的命令；`navi hub fetch-web --from` 补上之后，服务不重启就发；
//   · 自编译却沿用官方版本号：判出内容不一样；命令行（另一个进程）导入后，心跳把「Hub 上有了」告诉本机；
//   · 状态通知按本机收下的完整状态记：换了一份、「有没有」没变也要说，本机回 500 就心跳重试；几条同时在路上、
//     本机处理完成的先后和发出先后不同时，本机按序号只采用更新的，停在最新的那条上；本机采用了、回执丢了，
//     之后状态回到 Hub 上次确认过的那条，Hub 也用新号重申；
//   · `/constructor` 这类对象继承来的名字不当成产物里的文件；
//   · 本机掉线：离线页指到 `/hub`，`/hub` 不看本机在不在线、一律发 Hub 自带的那份前端（换电脑、解绑在那里做）；
//   · `navi hub list-web`、`navi hub set web-download-base`、`/api/hub/settings`。
//
// 跑法：npm -w server run test:hub-web-pages
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { bearer, bind, cleanup, fixture, http, navi, naviAsync, newMachine, sleep, startHub, startLocal, writeBundle, type Hub } from "./hub-test-kit.js";

const scriptHash = (code: string) => `'sha256-${createHash("sha256").update(code, "utf8").digest("base64")}'`;

async function until<T>(label: string, timeoutMs: number, probe: () => Promise<T | null | undefined | false>): Promise<T> {
  const started = Date.now();
  for (;;) {
    const hit = await probe().catch(() => null);
    if (hit) return hit;
    assert.ok(Date.now() - started < timeoutMs, `${timeoutMs}ms 内没等到：${label}`);
    await sleep(150);
  }
}

/** 假的发布地址：`/v<版本>/navi-web-<版本>.tar.gz`，记下每次被请求的路径。 */
async function releaseServer(bundles: Record<string, Buffer>): Promise<{ base: string; hits: string[]; close: () => void }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url!);
    const version = /^\/v([^/]+)\/navi-web-\1\.tar\.gz$/.exec(req.url!)?.[1];
    const gz = version ? bundles[version] : undefined;
    if (!gz) { res.writeHead(404); res.end("no such release"); return; }
    res.writeHead(200, { "content-type": "application/gzip", "content-length": gz.length });
    res.end(gz);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hits, close: () => server.close() };
}

let hub: Hub | null = null;
const servers: { close: () => void }[] = [];
try {
  hub = await startHub("pages");
  const { port, data } = hub;
  const admin = bearer(hub.adminKey);
  const member = bearer(hub.memberKey);
  const storeBuilds = () => readdirSync(join(data, "hub-web", "builds")).filter((name) => !name.startsWith("."));
  // 检出里构建过前端（web/dist）的话，Hub 启动时已经收进了它自带的那一份：之后的计数都以此为基线。
  const seeded = storeBuilds().length;

  const v040 = fixture("v040", "0.4.0");
  const v041 = fixture("v041", "0.4.1");
  const v042 = fixture("v042", "0.4.2");
  const dev = fixture("dev", "0.5.0-dev+abc", "dev");
  const custom = fixture("custom", "0.4.1", "custom-041");
  const dev2 = fixture("dev2", "0.5.0-dev+def", "dev2");
  const dev3 = fixture("dev3", "0.5.0-dev+ghi", "dev3");

  // ── 匿名：Hub 自带的那份（源码检出没构建过就是一页说明），不碰任何本机 ─────────────────────
  {
    const page = await http(port, "GET", "/");
    assert.ok(/navi-web-hash/.test(page.text) || /这台 Hub 没有自带前端/.test(page.text), `匿名看到的是 Hub 自带的前端：${page.text.slice(0, 200)}`);
  }

  // ── 命令行导入：签名包收、未签名和被改过的拒 ────────────────────────────────────────
  {
    const ok = navi(data, ["hub", "import-web", writeBundle("v040-signed", v040.signed)]);
    assert.equal(ok.status, 0, ok.out);
    assert.match(ok.out, /已导入：0\.4\.0（官方签名）/);
    const unsigned = navi(data, ["hub", "import-web", writeBundle("dev-unsigned", dev.unsigned)]);
    assert.equal(unsigned.status, 1, unsigned.out);
    assert.match(unsigned.out, /没有发布签名.*--allow-unsigned/);
    const tampered = Buffer.from(v041.signed);
    tampered[tampered.length - 20] ^= 0xff;
    const bad = navi(data, ["hub", "import-web", writeBundle("tampered", tampered)]);
    assert.equal(bad.status, 1, `被改过的包被拒：${bad.out}`);
    assert.equal(storeBuilds().length, seeded + 1, `被拒的包一个都没落进仓库：${storeBuilds()}`);
    assert.equal(navi(data, ["hub", "import-web"]).status, 2, "不给文件是用法错");
  }

  // ── 接上两台本机：张三 0.4.0（Hub 有），李四 开发版（Hub 没有）──────────────────────────
  const machineA = newMachine("pages-a");
  const machineB = newMachine("pages-b");
  await bind(hub, hub.adminKey, machineA);
  await bind(hub, hub.memberKey, machineB);
  const localA = startLocal({ hubUrl: hub.url, machine: machineA, name: "a", version: "0.4.0", webHash: v040.manifest.webHash, transport: "upgrade" });
  const localB = startLocal({ hubUrl: hub.url, machine: machineB, name: "b", version: dev.manifest.version, webHash: dev.manifest.webHash, transport: "upgrade" });
  await localA.waitFor((e) => e.ev === "connected", 20_000, "本机 A 连上");
  await localB.waitFor((e) => e.ev === "connected", 20_000, "本机 B 连上");
  const statusOf = (local: typeof localA, webHash: string, webOnHub: boolean, label: string, timeoutMs = 10_000) =>
    local.waitFor((e) => e.ev === "status" && e.body.webHash === webHash && e.body.webOnHub === webOnHub, timeoutMs, label);
  await statusOf(localA, v040.manifest.webHash, true, "本机 A 被告知 Hub 上有它这份");
  await statusOf(localB, dev.manifest.webHash, false, "本机 B 被告知 Hub 上没有它这份");

  // ── 按版本发页面 ───────────────────────────────────────────────────────────────
  {
    const page = await http(port, "GET", "/", { headers: admin });
    assert.equal(page.status, 200);
    assert.match(page.text, /<title>Navi 0\.4\.0<\/title>/, "发的是本机报的那一份");
    assert.equal(page.headers["cache-control"], "no-cache");
    assert.equal(page.headers.etag, undefined, "index.html 每次盖的凭据不同，不带 ETag");
    const csp = String(page.headers["content-security-policy"]);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.ok(csp.includes(`script-src 'self' ${scriptHash('window.BOOT="0.4.0"')}`), `CSP 只放 index.html 里那段内联脚本的 hash：${csp}`);
    assert.ok(!/script-src[^;]*unsafe-inline/.test(csp), "脚本不许 unsafe-inline");
    assert.match(page.text, /<meta name="navi-human-action-token" content="tok-a\.\d+">/, "凭据从本机页面文档上抬下来盖进去");
    assert.ok(page.text.includes(`<meta name="navi-web-hash" content="${v040.manifest.webHash}">`), "盖着这一份的指纹");
    assert.ok(!page.text.includes("LOCAL_CODE_RAN"), "本机文档里的脚本一个字都不到浏览器");
    const again = await http(port, "GET", "/projects/x/tasks/y", { headers: admin });
    assert.match(again.text, /<title>Navi 0\.4\.0<\/title>/, "SPA 路径也是 index.html");
    for (const path of ["/constructor", "/toString", "/__proto__"]) {
      const odd = await http(port, "GET", path, { headers: admin });
      assert.match(odd.text, /<title>Navi 0\.4\.0<\/title>/, `${path} 不是产物里的文件（只是对象继承来的名字），照 SPA 路径发 index.html`);
    }
    const tokens = [page, again].map((r) => /navi-human-action-token" content="([^"]+)"/.exec(r.text)![1]);
    assert.notEqual(tokens[0], tokens[1], "每次一份凭据");

    localA.setState({ version: "0.4.0", webHash: v040.manifest.webHash, token: "tok-a.1<img src=x onerror=alert(1)&" });
    const odd = await http(port, "GET", "/", { headers: admin });
    assert.equal(odd.status, 200);
    assert.ok(odd.text.includes('<meta name="navi-human-action-token" content="tok-a.1&lt;img src=x onerror=alert(1)&amp;">'), "凭据按属性转义后盖进去，插进去的只是数据");
    assert.ok(!odd.text.includes("<img"), "本机给的内容成不了标签");
    localA.setState({ version: "0.4.0", webHash: v040.manifest.webHash });

    const asset = await http(port, "GET", "/assets/index-040.js", { headers: admin });
    assert.equal(asset.status, 200);
    assert.match(String(asset.headers["content-type"]), /javascript/);
    assert.equal(asset.headers["cache-control"], "no-cache", "资源也不发永久缓存");
    assert.equal(asset.headers.etag, `"${v040.manifest.files["assets/index-040.js"]}"`, "ETag 是内容的 sha256");
    const cached = await http(port, "GET", "/assets/index-040.js", { headers: { ...admin, "if-none-match": String(asset.headers.etag) } });
    assert.equal(cached.status, 304, "内容没变回 304");
    assert.equal((await http(port, "GET", "/favicon.svg", { headers: admin })).headers["content-type"], "image/svg+xml");
    assert.equal((await http(port, "GET", "/assets/nope.js", { headers: admin })).status, 404, "没有的资源 404，不回 index.html");

    // 页面里的入口写明是哪一份，不登录也取得到（登录页自己就要用），缓存规则一样；这种地址只给产物里的文件。
    const files = `/_hub/web/${v040.manifest.webHash}/`;
    assert.ok(page.text.includes(`src="${files}assets/index-040.js"`), page.text);
    const addressed = await http(port, "GET", `${files}assets/index-040.js`);
    assert.equal(addressed.status, 200);
    assert.equal(addressed.text, asset.text);
    assert.equal(addressed.headers["cache-control"], "no-cache");
    assert.equal(addressed.headers.etag, asset.headers.etag);
    for (const path of [`${files}index.html`, files, `${files}constructor`, `${files}..%2Fmeta.json`, `${files}assets/nope.js`, `/_hub/web/${"0".repeat(64)}/assets/index-040.js`, "/_hub/web/constructor/assets/index-040.js"]) {
      assert.equal((await http(port, "GET", path, { headers: admin })).status, 404, path);
    }
  }

  // ── 开发版缺页面：管理员与成员各看到各的话；传上去 ─────────────────────────────────────
  {
    const page = await http(port, "GET", "/", { headers: member });
    assert.equal(page.status, 503);
    assert.match(page.text, /你的 Navi 是自己构建的版本/);
    assert.ok(page.text.includes(dev.manifest.webHash.slice(0, 12)), "说出版本和指纹");
    assert.match(page.text, /请管理员（张三）导入这一版界面/, "成员被告知找谁");
    assert.match(page.text, /Hub 只用自己保存的界面，不从你的电脑取/);

    assert.equal((await http(port, "POST", "/api/hub/web-builds", { headers: { cookie: "navi_session=x" }, body: dev.unsigned })).status, 401, "不带个人密钥 401");
    const refused = await http(port, "POST", "/api/hub/web-builds", { headers: member, body: dev.unsigned });
    assert.equal(refused.status, 403, "成员传不上去");
    assert.match(refused.json().error, /只有 Hub 管理员/);
    assert.equal(storeBuilds().length, seeded + 1, "被拒的上传一个字节都没落盘");

    const uploaded = await http(port, "POST", "/api/hub/web-builds", { headers: { ...admin, "content-type": "application/gzip" }, body: dev.unsigned });
    assert.equal(uploaded.status, 200, uploaded.text);
    assert.equal(uploaded.json().already, false);
    assert.equal(uploaded.json().build.webHash, dev.manifest.webHash);
    assert.equal(uploaded.json().build.claims[0].source, "upload");
    assert.equal(uploaded.json().build.claims[0].by, "张三");
    const broken = await http(port, "POST", "/api/hub/web-builds", { headers: admin, body: Buffer.from("not a bundle") });
    assert.equal(broken.status, 400, "坏包 400 并说原因");
    await statusOf(localB, dev.manifest.webHash, true, "传上去之后本机 B 被告知 Hub 上有了");
    const served = await http(port, "GET", "/", { headers: member });
    assert.match(served.text, /<title>Navi dev<\/title>/, "成员的页面换成他自己那份开发版");
  }

  // ── 状态通知乱序：本机处理完成的先后和 Hub 发出的先后不同 ──────────────────────────────────
  {
    // 李四重新构建出 dev2（Hub 没有）。本机扣住 Hub 心跳时发来的「没有」那条，管理员这时把 dev2 传上去：
    // 「有了」那条先处理完，「没有」那条后处理完。本机只采用序号更大的，最后停在「有了」。
    const mark = localB.events.length;
    const fresh = (e: any) => localB.events.indexOf(e) >= mark;
    localB.setState({ version: dev2.manifest.version, webHash: dev2.manifest.webHash, statusHold: true });
    const held = await localB.waitFor((e) => fresh(e) && e.ev === "status-held" && e.body.webHash === dev2.manifest.webHash, 25_000, "「Hub 上没有 dev2」那条被扣住");
    assert.equal(held.body.webOnHub, false);
    const up = await http(port, "POST", "/api/hub/web-builds", { headers: admin, body: dev2.unsigned });
    assert.equal(up.status, 200, up.text);
    const applied = await localB.waitFor((e) => fresh(e) && e.ev === "status" && e.body.webHash === dev2.manifest.webHash, 10_000, "「有了」那条先处理完、被采用");
    assert.equal(applied.body.webOnHub, true);
    assert.ok(applied.body.seq > held.body.seq, "后发的序号更大");
    await localB.waitFor((e) => fresh(e) && e.ev === "status-stale" && e.body.seq === held.body.seq, 10_000, "先发的「没有」后处理完：本机不采用");
    localB.setState({ version: dev2.manifest.version, webHash: dev2.manifest.webHash });
    assert.equal((await http(port, "GET", "/api/health", { headers: member })).json().hubStatus.webOnHub, true, "本机停在「有了」");
    assert.match((await http(port, "GET", "/", { headers: member })).text, /<title>Navi dev2<\/title>/);
  }

  // ── 回执丢了：本机采用了更新的一条、Hub 不知道；状态回到 Hub 上次确认过的那条也要重申 ─────────────
  {
    // 李四先确认停在「Hub 上有 dev2」。换成 dev3（Hub 没有）：本机采用「没有」，回执丢了。马上换回 dev2：
    // 现在要说的和 Hub 上次确认过的一样，可本机此刻停在「没有 dev3」上 —— Hub 得用新号再说一遍。
    const mark = localB.events.length;
    const fresh = (e: any) => localB.events.indexOf(e) >= mark;
    localB.setState({ version: dev3.manifest.version, webHash: dev3.manifest.webHash, statusDropAck: true });
    const dropped = await localB.waitFor((e) => fresh(e) && e.ev === "status-ack-dropped" && e.body.webHash === dev3.manifest.webHash,
      25_000, "「Hub 上没有 dev3」那条本机采用了、回执丢了");
    assert.equal(dropped.body.webOnHub, false);
    assert.equal(dropped.appliedSeq, dropped.body.seq, "本机确实采用了它");
    localB.setState({ version: dev2.manifest.version, webHash: dev2.manifest.webHash });
    const reaffirmed = await localB.waitFor((e) => fresh(e) && e.ev === "status" && e.body.webHash === dev2.manifest.webHash && e.body.seq > dropped.body.seq,
      25_000, "状态回到 Hub 上次确认过的那条：Hub 用新号重申");
    assert.equal(reaffirmed.body.webOnHub, true);
    assert.equal((await http(port, "GET", "/api/health", { headers: member })).json().hubStatus.webHash, dev2.manifest.webHash, "本机停在「有 dev2」");
  }

  // ── Hub 设置：下载地址 ──────────────────────────────────────────────────────────
  const release = await releaseServer({ "0.4.1": v041.signed });
  servers.push(release);
  {
    assert.equal((await http(port, "GET", "/api/hub/settings", { headers: member })).status, 403);
    assert.equal((await http(port, "PATCH", "/api/hub/settings", { headers: admin, body: { webDownloadBase: "ftp://x" } })).status, 400);
    const saved = await http(port, "PATCH", "/api/hub/settings", { headers: admin, body: { webDownloadBase: `${release.base}/` } });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.json().webDownloadBase, release.base, "去掉末尾的斜杠");
    assert.equal(saved.json().publicUrl, hub.url);
  }

  // ── 本机升级到 0.4.1（不重启，只换前端）：Hub 下载、先准备后发、只下一次、旧资源照发 ─────────────
  {
    localA.setState({ version: "0.4.1", webHash: v041.manifest.webHash });
    const first = await http(port, "GET", "/", { headers: admin });
    assert.equal(first.status, 503);
    assert.match(first.text, /正在准备 0\.4\.1 的页面/, `先说正在准备（没被当成自己构建的）：${first.text.slice(0, 300)}`);
    const served = await until("0.4.1 的页面", 15_000, async () => {
      const page = await http(port, "GET", "/", { headers: admin });
      return page.status === 200 && page.text.includes("<title>Navi 0.4.1</title>") && page;
    });
    assert.ok(served.text.includes(v041.manifest.webHash));
    assert.equal(release.hits.length, 1, `只下载了一次：${release.hits}`);
    assert.equal((await http(port, "GET", "/assets/index-041.js", { headers: admin })).status, 200);
    assert.equal((await http(port, "GET", "/assets/index-040.js", { headers: admin })).status, 200, "还开着的旧页面懒加载旧资源照样有");
    await statusOf(localA, v041.manifest.webHash, true, "本机 A 被告知 Hub 上有 0.4.1");
  }

  // ── 下载失败：如实说、给离线导入命令；fetch-web 补上，服务不重启就发 ─────────────────────────
  {
    localA.setState({ version: "0.4.2", webHash: v042.manifest.webHash });
    localB.setState({ version: "0.4.2", webHash: v042.manifest.webHash });
    const failed = await until("下载失败的页面", 15_000, async () => {
      const page = await http(port, "GET", "/", { headers: admin });
      return /这台 Hub 还没有 0\.4\.2 的页面/.test(page.text) && page;
    });
    assert.match(failed.text, /从发布地址下载失败：.*HTTP 404/);
    assert.ok(failed.text.includes("<code>navi hub import-web navi-web-0.4.2.tar.gz</code>"), "给出离线导入的命令");
    assert.match(failed.text, /你可以把官方的界面包下载下来/, "管理员看到的是「你可以」");
    const memberView = await http(port, "GET", "/", { headers: member });
    assert.match(memberView.text, /请管理员（张三）把官方的界面包传到服务器上导入/, "成员看到的是「请管理员」");

    const mirror = await releaseServer({ "0.4.2": v042.signed });
    servers.push(mirror);
    const fetched = await naviAsync(data, ["hub", "fetch-web", "v0.4.2", "--from", mirror.base]);
    assert.equal(fetched.status, 0, fetched.out);
    assert.match(fetched.out, /已导入：0\.4\.2（官方签名）/);
    assert.equal(navi(data, ["hub", "fetch-web", "dev"]).status, 2, "开发版不能预先拉");
    const page = await http(port, "GET", "/", { headers: admin });
    assert.match(page.text, /<title>Navi 0\.4\.2<\/title>/, "另一个进程导入的，服务不重启就发");
  }

  // ── 自编译却沿用官方版本号：判出内容不一样；命令行导入后心跳告诉本机 ─────────────────────────
  {
    localA.setState({ version: "0.4.1", webHash: custom.manifest.webHash });
    const page = await http(port, "GET", "/", { headers: admin });
    assert.equal(page.status, 503);
    assert.match(page.text, /你的 Navi 是自己构建的版本/);
    assert.match(page.text, /和官方 0\.4\.1 版的页面内容不一样/, "说清是同版本号不同内容");
    assert.match(page.text, /设置 → Hub →「上传界面」/, "管理员被告知怎么自己传");
    assert.equal(release.hits.filter((hit) => hit.includes("0.4.1")).length, 1, "官方 0.4.1 已经有了，不再去下载");

    const imported = navi(data, ["hub", "import-web", "--allow-unsigned", writeBundle("custom", custom.unsigned)]);
    assert.equal(imported.status, 0, imported.out);
    assert.match(imported.out, /已导入：0\.4\.1（未签名）/);
    await statusOf(localA, custom.manifest.webHash, true, "另一个进程导入后，心跳把「Hub 上有了」告诉本机", 25_000);
    assert.match((await http(port, "GET", "/", { headers: admin })).text, /<title>Navi custom-041<\/title>/);
  }

  // ── 状态通知：换了一份、「有没有」没变也要说；本机没收下就心跳重试 ──────────────────────────
  {
    // 自编译 0.4.1 → 官方 0.4.0：两份 Hub 都有（有 → 有）。本机先回 500 拒收，恢复后要等到重发。
    const mark = localA.events.length;
    const fresh = (e: any) => localA.events.indexOf(e) >= mark;
    localA.setState({ version: "0.4.0", webHash: v040.manifest.webHash, statusFail: true });
    await localA.waitFor((e) => fresh(e) && e.ev === "status-refused" && e.body.webHash === v040.manifest.webHash && e.body.webOnHub === true,
      25_000, "换了一份、「有没有」没变，照样告诉本机");
    localA.setState({ version: "0.4.0", webHash: v040.manifest.webHash });
    const retried = await localA.waitFor((e) => fresh(e) && e.ev === "status" && e.body.webHash === v040.manifest.webHash, 25_000, "本机拒收之后，心跳重试到它收下");
    assert.equal(retried.body.version, "0.4.0");
    assert.equal(retried.body.webOnHub, true);
  }

  // ── 列表、设置命令 ──────────────────────────────────────────────────────────────
  {
    const listed = navi(data, ["hub", "list-web"]);
    assert.equal(listed.status, 0, listed.out);
    assert.match(listed.out, /0\.4\.1\t\w{12}\t官方/);
    assert.match(listed.out, /0\.4\.1\t\w{12}\t自编译/);
    assert.match(listed.out, /本机设置上传 · 张三/);
    assert.match(listed.out, /发布地址下载/);
    const builds = (await http(port, "GET", "/api/hub/web-builds", { headers: admin })).json();
    assert.equal(builds.length, seeded + 6, `除了 Hub 自带的，六份：0.4.0、两份开发版、0.4.1、0.4.2、自编译 0.4.1（${builds.map((b: any) => b.version)}）`);
    assert.equal((await http(port, "GET", "/api/hub/web-builds", { headers: member })).status, 403);
    const reset = navi(data, ["hub", "set", "web-download-base", "default"]);
    assert.equal(reset.status, 0, reset.out);
    assert.match(reset.out, /改回从缺省地址下载：https:\/\/github\.com\/noroot777\/navi\/releases\/download/);
    assert.equal((await http(port, "GET", "/api/hub/settings", { headers: admin })).json().webDownloadBase, "", "服务跑着也立刻生效");
    assert.equal(navi(data, ["hub", "set", "web-download-base", "ftp://x"]).status, 1);
  }

  // ── 本机掉线：页面是离线页，已开着的页面要的资源照发 ───────────────────────────────────
  {
    await localA.stop();
    const offline = await until("本机 A 离线", 15_000, async () => {
      const page = await http(port, "GET", "/", { headers: admin });
      return page.text.includes("你的 Navi 不在线") ? page : null;
    });
    assert.match(offline.text, /<a href="\/hub\?machine=[0-9a-f]{8}">/, "离线页指到 Hub 自己那几页（换电脑、解绑），带着这台的编号");
    // `/hub` 不看本机在不在线，一律是 Hub 自带的那份前端（这份检出没构建过前端时是那页说明）。
    const own = await http(port, "GET", "/hub", { headers: admin });
    assert.doesNotMatch(own.text, /你的 Navi 不在线/);
    assert.ok(own.text.includes('name="navi-web-hash"') || own.text.includes("这台 Hub 没有自带前端"), own.text.slice(0, 300));
    assert.equal((await http(port, "GET", "/assets/index-041.js", { headers: admin })).status, 200, "掉线时资源照发");
    await localB.stop();
  }

  console.log("✓ hub-web-pages：按版本发页面、ETag/304、CSP、凭据转义后盖进去、导入与上传的闸、开发版缺页面、升级下载、下载失败与 fetch-web、同版本号自编译、心跳同步、list-web 与下载地址设置");
} finally {
  for (const server of servers) server.close();
  await hub?.stop();
  cleanup();
}
