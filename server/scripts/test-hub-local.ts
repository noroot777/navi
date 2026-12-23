// test:hub-local —— 本机这一侧（docs/hub.md 第 4、5.5、6、7、8 节）：真 Hub（`navi hub init` + `navi serve`）+ 真本机
// Navi（work 装配、NAVI_LOCAL_ONLY、夹具前端），浏览器那一头用 Hub 账号的个人密钥经 Hub 访问。
//
//   · 绑定：先预览（告知里写着 Hub 地址和管理员）、地址填错当场说该填哪个、没确认告知不收、绑上后隧道自己连上；
//     Hub 侧这两条接口收到不是对象的 JSON 答 400；Hub 按本机给的号记绑定，本机发起的撤回只删号对得上的那一条、并留墓碑
//     （撤回先到、创建后到也被拒）；
//     /api/health 的 hub 段报状态；飞书深链没填过的改成 Hub 的地址。
//   · 经 Hub 的请求：照常转给本机，但不算本机直连（health 不带 instance 段）；事件流收得到推送；终端默认关、打开才放；浏览目录关了就拒；
//     写操作和被拒的请求留账，标 Hub 账号名。
//   · 附件：Hub 答的身份状态不带目录，经 Hub 问本机拿得到，传上去的图取回来字节不变。
//   · 任务目录里的文件：正文里提到的认得出来、存得下来（中文名不乱），在那台电脑屏幕上打开的照旧拒；问一次文件在不在不留账。
//   · 前端：Hub 上没有这份开发版 → health 说没有；非管理员的密钥传不上去；管理员的传上去后 health 改说有；重新构建
//     （不重启）后 20 秒内又说没有；导出前端包。
//   · 断线恢复：Hub 重启、本机冻住 12 秒（模拟睡眠）后自动连回来。
//   · 收回：关掉「允许经 Hub 访问」当场断开、打开又连上；本机解绑当场失效且不再拨；Hub 上解绑后本机落「被拒」。
//     重新绑定时飞书深链填过别的地址要先问。
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import { join } from "node:path";
import { hubBindCanonical, hubUnbindCanonical } from "@navi/shared/hub";
import { fingerprintOf } from "../src/handoff-identity.js";
import { bearer, cleanup, http, newMachine, scratch, sleep, sse, startHub } from "./hub-test-kit.js";
import { bindLocal, startLocalNavi, writeWebRoot } from "./hub-local-kit.js";

let failures = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures++;
    console.error(`  ✗ ${name}\n    ${(error as Error).stack?.split("\n").slice(0, 6).join("\n    ")}`);
  }
}

const webRoot = `${scratch}/local-web`;
const firstBuild = writeWebRoot(webRoot, "dev+aaa1111", "first-build");
const hub = await startHub("hub");
const local = await startLocalNavi("local", webRoot);
const viaHub = (method: string, path: string, body?: unknown) =>
  http(hub.port, method, path, { headers: bearer(hub.memberKey), ...(body === undefined ? {} : { body }) });
/** 收紧开关会换一条隧道会话（在途的长流随旧会话结束）：等本机重新连上、Hub 那头也认到新会话，再发。 */
async function viaHubAfterReconnect(method: string, path: string) {
  await local.waitHub((h) => h?.state === "connected", "收紧后重新连上");
  const began = Date.now();
  for (;;) {
    const reply = await viaHub(method, path);
    if (reply.status !== 503) return reply;
    assert.ok(Date.now() - began < 5_000, `收紧后 5 秒内 Hub 还没认到新会话：${reply.text}`);
    await sleep(100);
  }
}
const bindCode = async (key = hub.memberKey) => (await http(hub.port, "POST", "/api/hub/bind-code", { headers: bearer(key) })).json().code as string;

try {
  await check("没绑定时：连接视图说没绑、带着本机指纹；health 的 hub 段是 null", async () => {
    const view = (await local.call("GET", "/api/hub/connection")).json();
    assert.equal(view.bound, false);
    assert.match(view.fingerprint, /^[0-9a-f]{64}$/);
    assert.equal(view.tunnel.state, "off");
    assert.equal(await local.hubHealth(), null);
  });

  await check("绑定前预览：告知写着 Hub 地址和管理员名字；地址填成别的说清该填哪个；码不作废", async () => {
    const code = await bindCode();
    const preview = await local.call("POST", "/api/hub/connection/preview", { hubUrl: hub.url, code });
    assert.equal(preview.status, 200, preview.text);
    const body = preview.json();
    assert.equal(body.preview.account.name, "李四");
    assert.deepEqual(body.preview.admins, ["张三"]);
    assert.ok(body.notice.includes(hub.url) && body.notice.includes("张三") && body.notice.includes("以你的身份操作"), body.notice);
    const wrong = await local.call("POST", "/api/hub/connection/preview", { hubUrl: `http://localhost:${hub.port}`, code });
    assert.equal(wrong.status, 409, wrong.text);
    assert.ok(wrong.json().error.includes(hub.url), wrong.text);
    const unacked = await local.call("POST", "/api/hub/connection", { hubUrl: hub.url, code });
    assert.equal(unacked.status, 400, "没确认告知不收");
    // 预览和没确认的那一次都没把码用掉。
    const bound = await local.call("POST", "/api/hub/connection", { hubUrl: hub.url, code, acknowledged: true });
    assert.equal(bound.status, 200, bound.text);
    assert.equal(bound.json().account.name, "李四");
    assert.deepEqual(bound.json().permissions, { terminal: false, fsBrowse: true, executors: true, accept: true });
  });

  await check("Hub 侧的绑定预览和本机自解绑收到不是对象的 JSON（null、数组）答 400", async () => {
    for (const path of ["/_hub/bind/preview", "/_hub/unbind"]) {
      for (const body of ["null", "[]"]) {
        const reply = await http(hub.port, "POST", path, { body, headers: { "content-type": "application/json" } });
        assert.equal(reply.status, 400, `${path} ${body} → ${reply.status} ${reply.text}`);
      }
    }
  });

  await check("Hub 按本机给的号记绑定，本机发起的撤回只删号对得上的那一条；撤过的号再来绑一律拒", async () => {
    const machine = newMachine("id-check");
    const key = createPrivateKey(machine.privateKeyPem);
    const host = new URL(hub.url).host;
    const signed = (canonical: string) => sign(null, Buffer.from(canonical), key).toString("base64");
    const bindAs = async (bindingId: string) => {
      const code = await bindCode(hub.adminKey);
      const ts = Date.now();
      const nonce = randomBytes(16).toString("hex");
      return http(hub.port, "POST", "/_hub/bind", { body: { code, publicKey: machine.publicKey, ts, nonce, bindingId, signature: signed(hubBindCanonical({ hubHost: host, ts, nonce, code })) } });
    };
    const unbindAs = (bindingId: string) => {
      const ts = Date.now();
      const nonce = randomBytes(16).toString("hex");
      const fingerprint = fingerprintOf(machine.publicKey);
      return http(hub.port, "POST", "/_hub/unbind", { body: { publicKey: machine.publicKey, bindingId, ts, nonce, signature: signed(hubUnbindCanonical({ hubHost: host, ts, nonce, fingerprint, bindingId })) } });
    };
    const first = await bindAs("first-binding-id-0001");
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json().bindingId, "first-binding-id-0001");
    const second = await bindAs("second-binding-id-002");
    assert.equal(second.status, 200, second.text);
    const stale = await unbindAs("first-binding-id-0001");
    assert.equal(stale.status, 200, stale.text);
    assert.deepEqual(stale.json(), { ok: true, removed: false }, "旧号的撤回对不上，什么也没删");
    const mine = () => (http(hub.port, "GET", "/api/hub/bindings", { headers: bearer(hub.adminKey) })).then((r) => (r.json() as any[]).filter((b) => b.fingerprint === fingerprintOf(machine.publicKey)));
    assert.equal((await mine()).length, 1, "新绑的那条还在");
    assert.deepEqual((await unbindAs("second-binding-id-002")).json(), { ok: true, removed: true });
    assert.equal((await mine()).length, 0);
    // 撤回先到（这一号 Hub 上从没有过）、创建后到：创建被拒，码不作废。
    assert.deepEqual((await unbindAs("never-created-id-0003")).json(), { ok: true, removed: false });
    const late = await bindAs("never-created-id-0003");
    assert.equal(late.status, 409, late.text);
    assert.equal((await mine()).length, 0, "迟到的创建没留下绑定");
    assert.equal((await bindAs("second-binding-id-002")).status, 409, "撤过的号也不能再用");
    assert.equal((await bindAs("bad id!")).status, 400, "号的形状不对不收");
  });

  await check("绑上后隧道自己连上，health 报地址、状态、通道", async () => {
    const health = await local.waitHub((h) => h?.state === "connected", "隧道连上");
    assert.equal(health.url, hub.url);
    assert.equal(health.transport, "upgrade");
    assert.equal(health.lastError, null);
    assert.ok(health.since);
  });

  await check("飞书深链没填过：绑上就改成 Hub 的地址，不用问", async () => {
    const status = (await local.call("GET", "/api/im/feishu/status")).json();
    assert.equal(status.options.publicBaseUrl, hub.url);
    const view = (await local.call("GET", "/api/hub/connection")).json();
    assert.deepEqual(view.feishuLink, { current: hub.url, hub: hub.url, pending: false });
  });

  await check("经 Hub 的请求转给本机，但不算本机直连：health 不带 instance 段，响应头带本机指纹", async () => {
    const health = await viaHub("GET", "/api/health");
    assert.equal(health.status, 200, health.text);
    assert.equal(health.json().ok, true);
    assert.equal(health.json().instance, undefined, `经 Hub 不该读到本机直连才有的 instance 段：${health.text}`);
    assert.equal(health.headers["x-navi-web-hash"], firstBuild.webHash);
    const projects = await viaHub("GET", "/api/projects");
    assert.equal(projects.status, 200, projects.text);
  });

  await check("附件的图经 Hub 取得到：身份状态是 Hub 答的、不带目录，目录由本机自己报，字节原样到", async () => {
    assert.equal((await viaHub("GET", "/api/auth/state")).json().resourceRoots, null);
    const roots = await viaHub("GET", "/api/resource-roots");
    assert.equal(roots.status, 200, roots.text);
    assert.deepEqual(roots.json(), (await local.call("GET", "/api/auth/state")).json().resourceRoots, "和直接打开时是同一份");
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const uploaded = (await viaHub("POST", "/api/uploads", { dataUrl: `data:image/png;base64,${png}`, name: "手机拍的.png" })).json();
    assert.equal(uploaded.path, join(roots.json().uploads, uploaded.id), "消息里记的路径就在报来的目录直下");
    const image = await viaHub("GET", uploaded.url);
    assert.equal(image.status, 200, image.text);
    assert.equal(image.headers["content-type"], "image/png");
    assert.equal(image.body.toString("base64"), png);
    assert.equal((await http(hub.port, "GET", "/api/resource-roots")).status, 401, "没登录 Hub 的问不到");
  });

  await check("任务目录里的文件经 Hub 认得出、下载得了；在那台电脑屏幕上打开的照旧拒", async () => {
    const repo = join(scratch, "hub-files");
    mkdirSync(join(repo, "docs"), { recursive: true });
    writeFileSync(join(repo, "docs", "周报 1.docx"), "docx-bytes");
    const project = (await local.call("POST", "/api/projects", { name: "文件", repoPath: repo })).json();
    const task = (await local.call("POST", "/api/tasks", { projectId: project.id, title: "看文件", body: "x" })).json();
    assert.ok(task.id, JSON.stringify(task));
    const at = `/api/tasks/${task.id}/file`;
    const located = await viaHub("POST", `${at}/locate`, { paths: ["docs/周报 1.docx", "docs/没有.md", "/etc/hosts"] });
    assert.equal(located.status, 200, located.text);
    assert.deepEqual(located.json().entries, { "docs/周报 1.docx": { path: "docs/周报 1.docx", kind: "file" }, "docs/没有.md": null, "/etc/hosts": null });
    const saved = await viaHub("GET", `${at}/raw?path=${encodeURIComponent("docs/周报 1.docx")}&download=1`);
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.headers["content-disposition"], `attachment; filename*=UTF-8''${encodeURIComponent("周报 1.docx")}`, "Hub 那道闸不改坏文件名");
    assert.equal(saved.text, "docx-bytes");
    for (const [method, path] of [["GET", `${at}/openers?path=docs`], ["POST", `${at}/open`], ["POST", `${at}/reveal`], ["POST", `${at}/open-in-ide`], ["GET", "/api/ides"]] as const) {
      assert.equal((await viaHub(method, path, method === "POST" ? { path: "docs" } : undefined)).status, 403, `${method} ${path}`);
    }
    await sleep(300);
    const audit = (await local.call("GET", "/api/hub/audit")).json() as any[];
    assert.ok(!audit.some((e) => e.path.endsWith("/file/locate")), "问一次文件在不在不算操作，不留账");
  });

  await check("经 Hub 的事件流收得到推送（HTTP/2 上不许带 HTTP/1 的逐跳头）", async () => {
    const events: any[] = [];
    const stop = sse(hub.port, "/api/events", bearer(hub.memberKey), (data) => events.push(data));
    try {
      const began = Date.now();
      while (!events.length) {
        assert.ok(Date.now() - began < 5_000, "5 秒内一条推送都没收到");
        await sleep(50);
      }
    } finally {
      stop();
    }
  });

  await check("终端默认关、打开开关才放；浏览目录默认开、关了就拒；开关只能在本机打开", async () => {
    const closed = await viaHub("GET", "/api/terminal-commands");
    assert.equal(closed.status, 403, closed.text);
    assert.equal(closed.json().hubDenied, true);
    assert.match(closed.json().error, /终端/);
    const on = await local.call("PATCH", "/api/hub/connection", { permissions: { terminal: true } });
    assert.equal(on.status, 200, on.text);
    const open = await viaHub("GET", "/api/terminal-commands");
    assert.equal(open.status, 200, open.text);
    await local.call("PATCH", "/api/hub/connection", { permissions: { terminal: false } });
    assert.equal((await viaHubAfterReconnect("GET", "/api/terminal-commands")).status, 403, "关回去当场生效");

    assert.equal((await viaHub("GET", "/api/fs/browse/root")).status, 200);
    await local.call("PATCH", "/api/hub/connection", { permissions: { fsBrowse: false } });
    const fs = await viaHubAfterReconnect("GET", "/api/fs/browse/root");
    assert.equal(fs.status, 403, fs.text);
    await local.call("PATCH", "/api/hub/connection", { permissions: { fsBrowse: true } });
  });

  await check("写操作和被拒的请求留账，标 Hub 账号名", async () => {
    const write = await viaHub("PATCH", "/api/settings", {});
    assert.ok(write.status < 500, write.text);
    await sleep(300);
    const audit = (await local.call("GET", "/api/hub/audit")).json() as any[];
    assert.ok(audit.some((e) => e.method === "PATCH" && e.path === "/api/settings" && e.hubUser === "李四" && e.denied === null), JSON.stringify(audit.slice(0, 5)));
    assert.ok(audit.some((e) => e.path === "/api/terminal-commands" && e.status === 403 && e.denied), "被拒的那次也记了");
    assert.ok(!audit.some((e) => e.method === "GET" && e.denied === null), "放行的读不记");
  });

  await check("Hub 上没有这份开发版前端：health 说没有；连接视图给出导出文件名和导入命令", async () => {
    const health = await local.waitHub((h) => h?.webOnHub === false, "「Hub 上没有这份前端」");
    assert.equal(health.state, "connected");
    const view = (await local.call("GET", "/api/hub/connection")).json();
    assert.equal(view.web.webHash, firstBuild.webHash);
    assert.equal(view.web.exportName, `navi-web-dev-aaa1111-${firstBuild.webHash.slice(0, 12)}.tar.gz`);
    assert.equal(view.web.importCommand, `navi hub import-web --allow-unsigned ${view.web.exportName}`);
  });

  await check("导出前端包：和官方包同形状（manifest + files/），没有签名", async () => {
    const exported = await local.call("GET", "/api/hub/export-web");
    assert.equal(exported.status, 200, exported.text);
    assert.match(String(exported.headers["content-disposition"]), /navi-web-dev-aaa1111-/);
    const tar = gunzipSync(exported.body).toString("latin1");
    assert.ok(tar.includes("manifest.json") && tar.includes("files/index.html"), "包里有 manifest 和文件");
    assert.ok(!tar.includes("manifest.sig"), "没有签名");
  });

  await check("把这份前端传到 Hub：非管理员的密钥 403 不落盘；管理员的传上去后 health 改说有", async () => {
    const member = await local.call("POST", "/api/hub/upload-web", { adminKey: hub.memberKey });
    assert.equal(member.status, 502, member.text);
    assert.equal(member.json().hubStatus, 403);
    assert.match(member.json().error, /只有 Hub 管理员/);
    const builds = (await http(hub.port, "GET", "/api/hub/web-builds", { headers: bearer(hub.adminKey) })).json() as any[];
    assert.ok(!builds.some((b) => b.webHash === firstBuild.webHash), "非管理员传的没进仓库");
    const admin = await local.call("POST", "/api/hub/upload-web", { adminKey: hub.adminKey });
    assert.equal(admin.status, 200, admin.text);
    assert.equal(admin.json().build.webHash, firstBuild.webHash);
    await local.waitHub((h) => h?.webOnHub === true, "「Hub 上有这份前端」", 10_000);
  });

  await check("重新构建、不重启：20 秒内 health 改说 Hub 上没有新的这份", async () => {
    const rebuilt = writeWebRoot(webRoot, "dev+bbb2222", "second-build");
    const began = Date.now();
    await local.waitHub((h) => h?.webOnHub === false, "新构建「Hub 上没有」", 20_000);
    const view = (await local.call("GET", "/api/hub/connection")).json();
    assert.equal(view.web.webHash, rebuilt.webHash);
    console.log(`    （${Date.now() - began}ms）`);
  });

  await check("Hub 重启后自动连回来", async () => {
    await hub.stop();
    const down = await local.waitHub((h) => h?.state !== "connected", "发现断开", 30_000);
    assert.ok(down.state === "connecting" || down.state === "error", JSON.stringify(down));
    await hub.restart();
    const began = Date.now();
    await local.waitHub((h) => h?.state === "connected", "重连", 30_000);
    assert.equal((await viaHub("GET", "/api/projects")).status, 200);
    console.log(`    （Hub 起来后 ${Date.now() - began}ms 连回）`);
  });

  await check("本机冻住 12 秒（睡眠）后自动恢复", async () => {
    local.pause();
    await sleep(12_000);
    local.resume();
    const began = Date.now();
    for (;;) {
      const reply = await viaHub("GET", "/api/projects").catch(() => null);
      if (reply?.status === 200) break;
      assert.ok(Date.now() - began < 20_000, `醒来 20 秒内没恢复：${reply?.status} ${reply?.text}`);
      await sleep(200);
    }
    console.log(`    （醒来后 ${Date.now() - began}ms 恢复）`);
  });

  await check("关掉「允许经 Hub 访问」当场断开（不解绑），打开又连上", async () => {
    const off = await local.call("PATCH", "/api/hub/connection", { enabled: false });
    assert.equal(off.status, 200, off.text);
    assert.equal(off.json().tunnel.state, "off");
    const offline = await viaHub("GET", "/api/projects");
    assert.equal(offline.status, 503, offline.text);
    assert.equal(offline.json().bound, true, "还绑着");
    await local.call("PATCH", "/api/hub/connection", { enabled: true });
    await local.waitHub((h) => h?.state === "connected", "重新打开后连上");
    assert.equal((await viaHub("GET", "/api/projects")).status, 200);
  });

  await check("本机断开并解绑：Hub 上的绑定没了，经 Hub 当场 503，本机不再拨", async () => {
    const unbound = await local.call("DELETE", "/api/hub/connection");
    assert.equal(unbound.status, 200, unbound.text);
    assert.equal(unbound.json().hubUnbound, true);
    assert.equal(unbound.json().view.bound, false);
    const after = await viaHub("GET", "/api/projects");
    assert.equal(after.status, 503, after.text);
    assert.equal(after.json().bound, false);
    const bindings = (await http(hub.port, "GET", "/api/hub/bindings", { headers: bearer(hub.memberKey) })).json() as any[];
    assert.equal(bindings.length, 0);
    await sleep(1_500);
    assert.equal(await local.hubHealth(), null);
    assert.ok(!/Hub 隧道连上了/.test(local.log().split("解绑了 Hub").at(-1) ?? ""), "解绑之后没再拨");
  });

  await check("重新绑定：飞书深链填过别的地址要先问，答「改」才改", async () => {
    const own = "http://mac.tailnet.ts.net:4317";
    assert.equal((await local.call("PATCH", "/api/im/feishu/options", { publicBaseUrl: own })).status, 200);
    const view = await bindLocal(local, hub.url, await bindCode());
    assert.deepEqual(view.feishuLink, { current: own, hub: hub.url, pending: true });
    const answered = await local.call("POST", "/api/hub/connection/feishu-link", { use: "hub" });
    assert.equal(answered.status, 200, answered.text);
    assert.deepEqual(answered.json().feishuLink, { current: hub.url, hub: hub.url, pending: false });
    await local.waitHub((h) => h?.state === "connected", "重新绑定后连上");
  });

  await check("在 Hub 上解绑：经 Hub 当场 503，本机落「被拒」并写着原因", async () => {
    const fingerprint = (await local.call("GET", "/api/hub/connection")).json().fingerprint;
    const removed = await http(hub.port, "DELETE", `/api/hub/bindings/${fingerprint}`, { headers: bearer(hub.memberKey) });
    assert.equal(removed.status, 200, removed.text);
    assert.equal((await viaHub("GET", "/api/projects")).status, 503);
    const refused = await local.waitHub((h) => h?.state === "refused", "被拒", 15_000);
    assert.match(refused.lastError, /没有绑定|解绑/);
  });
} finally {
  await local.stop();
  await hub.stop();
  cleanup();
}

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exit(1);
}
console.log("\n全部通过");
process.exit(0);
