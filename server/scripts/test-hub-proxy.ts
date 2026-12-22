// test:hub-proxy —— 本机连 Hub 经代理、认系统证书（docs/hub.md 第 9 节「本机客户端的 Windows 行为」）：
//
//   · 端到端：真 Hub（公网地址 https://hub.test）+ 一个会解密 TLS 的「公司代理」（要认证；CONNECT 之后用测试 CA 签的
//     hub.test 证书终止 TLS，再明文接到 Hub）+ 真本机 Navi（桌面版默认的 NAVI_LOCAL_ONLY、HTTPS_PROXY 带凭据、
//     NODE_EXTRA_CA_CERTS 信这张 CA）：绑定和隧道都经代理（代理只看到 CONNECT hub.test:443，升级请求在 TLS 里面），
//     经 Hub 的请求走得通；
//   · 同一台本机去掉对这张 CA 的信任再起：隧道落 error、errorKind=cert，原因写「证书不受信」和经的哪个代理；
//     不信这张 CA 的本机去绑定，当场答「证书不受信」，不笼统说连不上；
//   · 拨号那一层逐种失败各说各的：代理要认证（407）、代理不放行（403）、连不上代理、证书不受信、系统开着 PAC 却问不出
//     该走哪个代理（不直连）；给了 CA 时 CONNECT + TLS 拿得到连接；
//   · 系统（PAC）给的那条路没连上：下一次拨号重新问系统，不接着用缓存；连得上的答案才留着用；
//   · 系统证书库进了信任列表，而且跟着变：没过校验之后装上的 CA 下一次连接就认，撤掉的 CA 过了五分钟不再认；带着
//     --use-system-ca 启动的、早发起的读取晚回来的，撤掉的也不会再混回来；
//   · https:// 的代理自己的证书没过校验：说的是代理的证书，不说成 Hub 的；
//   · Hub 的地址是 IP（v4、v6）时经代理一样连得上，证书上没写这个 IP 就不认；
//   · 时限从问系统该走哪个代理算起；代理地址写坏了归到代理那一跳；PAC 的提示不把连 Hub 说成也不支持。
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { join } from "node:path";
import { promisify } from "node:util";
import { describeHubNetError, hubNetFailure, openHubSocket } from "../src/hub/outbound.js";
import { forgetTrustedCa, hubTrustedCa, readSystemCa, setSystemCaReaderForTests } from "../src/hub/trusted-ca.js";
import { relayProxyPlan, setAutoProxyAskerForTests } from "../src/proxy-route.js";
import { setSystemProxyReaderForTests } from "../src/system-proxy.js";
import { bearer, cleanup, freePort, http, scratch } from "./hub-test-kit.js";
import { startHub } from "./hub-test-kit.js";
import { bindLocal, startLocalNavi, writeWebRoot, type LocalNavi } from "./hub-local-kit.js";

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

// ── 测试 CA 和 hub.test 的证书（openssl 现签，只活这一次）──────────────────────────────────────────
const pki = join(scratch, "pki");
mkdirSync(pki, { recursive: true });
// Windows 不自带 openssl，用 Git for Windows 里的那份
const gitOpenssl = join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "openssl.exe");
const openssl = process.platform === "win32" && existsSync(gitOpenssl) ? gitOpenssl : "openssl";
const ssl = (...args: string[]) => execFileSync(openssl, args, { cwd: pki, stdio: "pipe" });
ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=Navi Test MITM CA",
  "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign");
ssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=hub.test");
writeFileSync(join(pki, "leaf.ext"), "subjectAltName=DNS:hub.test,IP:192.0.2.12,IP:2001:db8::12\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n");
ssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "2", "-extfile", "leaf.ext");
const caFile = join(pki, "ca.pem");
const ca = readFileSync(caFile, "utf8");
const leaf = { key: readFileSync(join(pki, "leaf.key")), cert: readFileSync(join(pki, "leaf.pem")) };

// ── 「公司代理」：要基本认证（credentials 给 null 就不要），CONNECT 到 deny.test 回 403，其余回 200 后终止 TLS、明文接到 Hub ─────────────────
type Proxy = { port: number; connects: string[]; close: () => void };
function startProxy(upstreamPort: number, credentials: string | null): Promise<Proxy> {
  const connects: string[] = [];
  const expected = credentials === null ? undefined : `Basic ${Buffer.from(credentials).toString("base64")}`;
  const server = net.createServer((client) => {
    let head = Buffer.alloc(0);
    client.on("error", () => client.destroy());
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      client.off("data", onData);
      const lines = head.subarray(0, end).toString("latin1").split("\r\n");
      const target = /^CONNECT (\S+) HTTP\/1\.1$/.exec(lines[0]!)?.[1] ?? "";
      const auth = lines.find((line) => /^proxy-authorization:/i.test(line))?.replace(/^[^:]+:\s*/, "");
      connects.push(target);
      if (expected && auth !== expected) return void client.end("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"corp\"\r\nContent-Length: 0\r\n\r\n");
      if (target.startsWith("deny.test")) return void client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const decrypted = new tls.TLSSocket(client, { isServer: true, ...leaf });
      const upstream = net.connect(upstreamPort, "127.0.0.1");
      const drop = () => { decrypted.destroy(); upstream.destroy(); };
      decrypted.on("error", drop);
      upstream.on("error", drop);
      decrypted.pipe(upstream).pipe(decrypted);
    };
    client.on("data", onData);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () =>
    resolve({ port: (server.address() as net.AddressInfo).port, connects, close: () => server.close() })));
}

// 本进程里那几条（拨号层的分类）也经环境变量指定代理：小写的优先，两份都写上，开发机自己的代理变量不能漏进来。
function useProxy(proxy: string | null): void {
  for (const name of ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "no_proxy", "NO_PROXY", "all_proxy", "ALL_PROXY"]) delete process.env[name];
  if (proxy) for (const name of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"]) process.env[name] = proxy;
}

const webRoot = `${scratch}/proxy-web`;
writeWebRoot(webRoot, "dev+bbb2222", "proxy-build");
const hub = await startHub("hub-proxy", { publicUrl: "https://hub.test" });
const proxy = await startProxy(hub.port, "corp:s3cret");
const proxyWithAuth = `http://corp:s3cret@127.0.0.1:${proxy.port}`;
const viaHub = (path: string) => http(hub.port, "GET", path, { headers: bearer(hub.memberKey) });
const bindCode = async () => (await http(hub.port, "POST", "/api/hub/bind-code", { headers: bearer(hub.memberKey) })).json().code as string;
const locals: LocalNavi[] = [];
const local = async (label: string, env: Record<string, string>) => {
  const started = await startLocalNavi(label, webRoot, { env });
  locals.push(started);
  return started;
};

try {
  await check("系统证书库进了信任列表（同 --use-system-ca），Node 自带的根证书也在", async () => {
    const trusted = new Set(await hubTrustedCa());
    for (const cert of tls.getCACertificates("system")) assert.ok(trusted.has(cert), "系统证书库里的根证书没进信任列表");
    assert.ok(tls.rootCertificates.every((cert) => trusted.has(cert)), "Node 自带的根证书丢了");
    assert.deepEqual(new Set(await readSystemCa()), new Set(tls.getCACertificates("system")), "另起进程读出来的和本进程读的是同一份");
  });

  let corp: LocalNavi;
  await check("桌面版默认的 NAVI_LOCAL_ONLY 下经要认证、会解密 TLS 的代理：绑定、连上隧道，经 Hub 的请求走得通", async () => {
    const before = proxy.connects.length;
    corp = await local("corp", { HTTPS_PROXY: proxyWithAuth, NODE_EXTRA_CA_CERTS: caFile });
    const view = await bindLocal(corp, hub.url, await bindCode());
    assert.equal(view.account.name, "李四");
    const connected = await corp.waitHub((h) => h?.state === "connected", "经代理连上隧道");
    assert.equal(connected.transport, "upgrade", "升级请求在 TLS 里面，代理看不到、不会拦，不用退到 WebSocket");
    assert.equal(connected.errorKind, null);
    const seen = proxy.connects.slice(before);
    assert.ok(seen.length >= 3 && seen.every((target) => target === "hub.test:443"), `绑定（预览、绑定）和隧道都该经代理 CONNECT hub.test:443：${JSON.stringify(seen)}`);
    const health = await viaHub("/api/health");
    assert.equal(health.status, 200, health.text);
    assert.equal(health.json().ok, true);
  });

  await check("同一台本机不再信这张 CA：隧道落 error、errorKind=cert，原因写「证书不受信」、经的哪个代理", async () => {
    await corp.stop();
    corp = await local("corp", { HTTPS_PROXY: proxyWithAuth });
    const failed = await corp.waitHub((h) => h?.state === "error" && h.errorKind === "cert", "证书不受信", 30_000);
    assert.match(failed.lastError, /^证书不受信（[A-Z_]+）（经代理 http:\/\/\*\*\*@127\.0\.0\.1:\d+）：多半是代理解密了 HTTPS/, failed.lastError);
    assert.ok(!failed.lastError.includes("s3cret"), "代理的凭据不进原因");
    const view = (await corp.call("GET", "/api/hub/connection")).json();
    assert.equal(view.tunnel.errorKind, "cert");
    assert.equal((await viaHub("/api/health")).status, 503, "本机不在线");
  });

  await check("不信这张 CA 的本机去绑定：当场答「证书不受信」，码不作废", async () => {
    const stranger = await local("stranger", { HTTPS_PROXY: proxyWithAuth });
    const code = await bindCode();
    const preview = await stranger.call("POST", "/api/hub/connection/preview", { hubUrl: hub.url, code });
    assert.equal(preview.status, 502, preview.text);
    assert.match(preview.json().error, /^证书不受信/, preview.text);
    assert.equal((await stranger.call("GET", "/api/hub/connection")).json().bound, false);
  });

  await check("代理要认证（没带凭据）：PROXY_AUTH，归到代理那一跳，说清只会基本认证", async () => {
    useProxy(`http://127.0.0.1:${proxy.port}`);
    const error = await openHubSocket("https://hub.test", { ca, timeoutMs: 5_000 }).then(() => null, (e: unknown) => e);
    assert.equal(hubNetFailure(error), "proxy");
    assert.match(describeHubNetError(error), /^代理 http:\/\/127\.0\.0\.1:\d+ 要求认证（HTTP\/1\.1 407 .*）：Navi 只会基本认证/);
  });

  await check("代理不放行（403）、连不上代理、给了 CA 时经代理拿得到 TLS 连接", async () => {
    useProxy(proxyWithAuth);
    const denied = await openHubSocket("https://deny.test", { ca, timeoutMs: 5_000 }).then(() => null, (e: unknown) => e);
    assert.equal(hubNetFailure(denied), "proxy");
    assert.match(describeHubNetError(denied), /^代理 http:\/\/\*\*\*@127\.0\.0\.1:\d+ 不放行到 Hub 的连接（HTTP\/1\.1 403 Forbidden）/);
    const socket = await openHubSocket("https://hub.test", { ca, timeoutMs: 5_000 });
    assert.equal((socket as tls.TLSSocket).authorized, true);
    socket.destroy();
    useProxy(`http://127.0.0.1:${await freePort()}`);
    const unreachable = await openHubSocket("https://hub.test", { ca, timeoutMs: 5_000 }).then(() => null, (e: unknown) => e);
    assert.equal(hubNetFailure(unreachable), "proxy");
    assert.match(describeHubNetError(unreachable), /^连不上代理 http:\/\/127\.0\.0\.1:\d+（ECONNREFUSED）/);
  });

  await check("没给 CA、信任列表里也没有：证书不受信，提示多半是代理解密了 HTTPS", async () => {
    useProxy(proxyWithAuth);
    const error = await openHubSocket("https://hub.test", { timeoutMs: 5_000 }).then(() => null, (e: unknown) => e);
    assert.equal(hubNetFailure(error), "cert");
    assert.match(describeHubNetError(error), /^证书不受信（[A-Z_]+）（经代理 .*）：多半是代理解密了 HTTPS、换上了它自己的证书：把它的根证书装进系统证书库/);
  });

  const dial = (url: string, options: { ca?: string; timeoutMs?: number } = {}) => openHubSocket(url, { timeoutMs: 5_000, ...options })
    .then((socket) => { socket.destroy(); return null; }, (e: unknown) => e);

  await check("Hub 的地址是 IP（v4、v6）：经代理照样连得上；证书上没写这个 IP 的不认，也不劝人装根证书", async () => {
    useProxy(proxyWithAuth);
    const before = proxy.connects.length;
    assert.equal(await dial("https://192.0.2.12", { ca }), null);
    assert.equal(await dial("https://[2001:db8::12]", { ca }), null);
    assert.deepEqual(proxy.connects.slice(before), ["192.0.2.12:443", "[2001:db8::12]:443"]);
    for (const other of ["https://192.0.2.13", "https://[2001:db8::13]", "https://other.test"]) {
      const error = await dial(other, { ca });
      assert.equal(hubNetFailure(error), "cert", other);
      assert.match(describeHubNetError(error), /^证书不受信（ERR_TLS_CERT_ALTNAME_INVALID）.*不是发给 Hub 这个地址的/);
      assert.ok(!describeHubNetError(error).includes("根证书"), "名字对不上，装根证书没用");
    }
  });

  await check("系统证书库变了跟着变：没过校验之后装上的 CA 下一次就认；认过的五分钟内不重读；撤掉的到时不再认；读不出来沿用上一份", async () => {
    useProxy(proxyWithAuth);
    let installed: string[] | null = [];
    let reads = 0;
    setSystemCaReaderForTests(async () => {
      reads++;
      if (!installed) throw new Error("测试：读不出来");
      return installed;
    });
    const realNow = Date.now;
    const later = (minutes: number) => { Date.now = () => realNow() + minutes * 60_000; };
    try {
      assert.equal(hubNetFailure(await dial("https://hub.test")), "cert");
      installed = [ca];
      assert.equal(await dial("https://hub.test"), null, "装上之后的下一次就该连得上");
      assert.equal(await dial("https://hub.test"), null);
      assert.equal(reads, 2, "连得上之后用缓存");
      installed = null;
      later(6);
      assert.equal(await dial("https://hub.test"), null, "读不出来沿用上一份");
      installed = [];
      assert.equal(hubNetFailure(await dial("https://hub.test")), "cert", "沿用的那份不留着用：下一次连接就重读，撤掉的不再认");
      assert.equal(reads, 4);
      installed = [ca];
      assert.equal(await dial("https://hub.test"), null);
      installed = [];
      assert.equal(await dial("https://hub.test"), null, "五分钟内用缓存");
      later(12);
      assert.equal(hubNetFailure(await dial("https://hub.test")), "cert", "撤掉的 CA 过了五分钟不再认");
      assert.equal(reads, 6);
    } finally {
      Date.now = realNow;
      setSystemCaReaderForTests();
    }
  });

  await check("Node 的默认名单里混着旧的系统证书（--use-system-ca）：系统撤掉的照样不认，额外给的和自带的还在", async () => {
    useProxy(proxyWithAuth);
    const before = tls.getCACertificates("default");
    setSystemCaReaderForTests(async () => []);
    tls.setDefaultCACertificates([...before, ca]);
    try {
      assert.equal(hubNetFailure(await dial("https://hub.test")), "cert", "默认名单里带着的旧系统证书不算数");
    } finally {
      tls.setDefaultCACertificates(before);
      setSystemCaReaderForTests();
    }
    // 真带着这个开关起一个进程：系统这时答「一张都没有」，名单里就只该剩自带的和 NODE_EXTRA_CA_CERTS 给的
    const script = `
      const tls = await import("node:tls");
      const { hubTrustedCa, setSystemCaReaderForTests } = await import(${JSON.stringify(new URL("../src/hub/trusted-ca.ts", import.meta.url).href)});
      setSystemCaReaderForTests(async () => []);
      const { X509Certificate } = await import("node:crypto");
      // 按指纹比：Windows 证书库里也有 Node 自带的那些，同一张证书、文本末尾的换行不同
      const prints = (certs) => new Set(certs.map((cert) => new X509Certificate(cert).fingerprint256));
      const of = (kind) => tls.getCACertificates(kind);
      const fixed = prints([...of("bundled"), ...of("extra")]);
      const beyond = (certs) => [...prints(certs)].filter((print) => !fixed.has(print)).length;
      const list = await hubTrustedCa();
      console.log(JSON.stringify({ extra: of("extra").length, stale: beyond(of("default")), kept: beyond(list), missing: [...fixed].filter((print) => !prints(list).has(print)).length }));`;
    const { stdout } = await promisify(execFile)(process.execPath, ["--use-system-ca", "--import", "tsx", "--input-type=module", "-e", script], { env: { ...process.env, NODE_EXTRA_CA_CERTS: caFile } });
    const seen = JSON.parse(stdout.trim().split("\n").at(-1)!);
    console.log(`    --use-system-ca 的进程：${JSON.stringify(seen)}`);
    assert.deepEqual({ extra: seen.extra, kept: seen.kept, missing: seen.missing }, { extra: 1, kept: 0, missing: 0 });
  });

  await check("早发起的读取晚回来：不盖掉后来读到的，之后读不出来沿用的也是新的那份；一次都没读成过，只认固定的那部分", async () => {
    const pending: { done: (certs: string[]) => void; fail: (error: Error) => void }[] = [];
    setSystemCaReaderForTests(() => new Promise((done, fail) => pending.push({ done, fail })));
    try {
      const failed = hubTrustedCa();
      pending[0]!.fail(new Error("测试：读不出来"));
      const fixed = await failed;
      assert.deepEqual(new Set(fixed), new Set(tls.getCACertificates("default")), "自带的都在，本进程自己读的那份系统证书不拿来顶替");
      const older = hubTrustedCa();
      forgetTrustedCa();
      const newer = hubTrustedCa();
      pending[2]!.done([]);
      assert.ok(!(await newer).includes(ca));
      pending[1]!.done([ca]);
      await older;
      assert.ok(!(await hubTrustedCa()).includes(ca), "手上的名单还是新的那份");
      forgetTrustedCa();
      const fallback = hubTrustedCa();
      pending[3]!.fail(new Error("测试：读不出来"));
      assert.ok(!(await fallback).includes(ca), "沿用的是后来读到的，撤掉的没有混回来");
    } finally {
      setSystemCaReaderForTests();
    }
  });

  await check("https:// 的代理自己的证书没过校验：说的是代理的证书，不说成 Hub 的，也不说代理解密了 HTTPS", async () => {
    const secureProxy = tls.createServer({ ...leaf }, (socket) => socket.on("error", () => {}));
    secureProxy.on("tlsClientError", () => {});
    await new Promise<void>((ready) => secureProxy.listen(0, "127.0.0.1", ready));
    const address = `https://127.0.0.1:${(secureProxy.address() as net.AddressInfo).port}`;
    useProxy(address);
    try {
      setSystemCaReaderForTests(async () => []);
      const untrusted = await dial("https://hub.test", { ca });
      assert.equal(hubNetFailure(untrusted), "cert");
      assert.match(describeHubNetError(untrusted), /^证书不受信（[A-Z_]+）（代理 https:\/\/127\.0\.0\.1:\d+ 自己的证书）：把签发它的根证书装进系统证书库/);
      setSystemCaReaderForTests(async () => [ca]);
      const misnamed = await dial("https://hub.test", { ca });
      assert.equal(hubNetFailure(misnamed), "cert");
      assert.match(describeHubNetError(misnamed), /^证书不受信（ERR_TLS_CERT_ALTNAME_INVALID）（代理 .* 自己的证书）：这张证书不是发给这个代理地址的/);
      for (const error of [untrusted, misnamed]) assert.doesNotMatch(describeHubNetError(error), /Hub|解密/);
    } finally {
      setSystemCaReaderForTests();
      secureProxy.close();
    }
  });

  await check("代理地址写坏了：归到代理那一跳，说清该怎么写，不带出凭据", async () => {
    useProxy("http://corp:s3cret@bad host:8080");
    const error = await dial("https://hub.test", { ca });
    assert.equal(hubNetFailure(error), "proxy");
    assert.match(describeHubNetError(error), /代理地址/);
    assert.ok(!describeHubNetError(error).includes("s3cret"));
  });

  await check("时限从问系统该走哪个代理算起；到点没问完的那一次接着问，答案给下一次拨号用", async () => {
    useProxy(null);
    const open = await startProxy(hub.port, null);
    let asked = 0;
    setSystemProxyReaderForTests(async () => ({ platform: "测试", http: null, https: null, bypass: [], unsupported: ["PAC 自动配置（http://wpad.corp/proxy.pac）"], autoConfig: true }));
    setAutoProxyAskerForTests(async () => {
      asked++;
      await new Promise((wake) => setTimeout(wake, 1_500));
      return `http://127.0.0.1:${open.port}`;
    });
    try {
      const at = Date.now();
      const error = await dial("https://hub.test", { ca, timeoutMs: 300 });
      assert.ok(Date.now() - at < 1_200, `300 毫秒的时限，等了 ${Date.now() - at} 毫秒`);
      assert.equal(hubNetFailure(error), "proxy");
      assert.match(describeHubNetError(error), /没问出系统该走哪个代理/);
      assert.equal(await dial("https://hub.test", { ca }), null);
      assert.equal(asked, 1);
      const { notice } = await relayProxyPlan();
      assert.match(notice ?? "", /只在连 Hub 时照它走，转发模型请求时不支持、未生效/);
    } finally {
      setAutoProxyAskerForTests();
      setSystemProxyReaderForTests();
      open.close();
    }
  });

  await check("系统开着 PAC / 自动检测、却问不出这个地址该走哪：不直连，归到代理那一跳", async () => {
    useProxy(null);
    // 非 Windows 上没有系统可问（PowerShell 起不来），正好就是「问不出来」。Windows 上真问一次在 docs/hub.md 第 9 节的实测记录里。
    if (process.platform === "win32") return;
    setSystemProxyReaderForTests(async () => ({ platform: "测试", http: null, https: null, bypass: [], unsupported: ["PAC 自动配置（http://wpad.corp/proxy.pac）"], autoConfig: true }));
    try {
      const error = await openHubSocket("https://hub.test", { ca, timeoutMs: 5_000 }).then(() => null, (e: unknown) => e);
      assert.equal(hubNetFailure(error), "proxy");
      assert.match(describeHubNetError(error), /^问系统的 PAC \/ 自动检测该走哪个代理失败（.*），为免绕过系统代理不直连/);
    } finally {
      setSystemProxyReaderForTests();
    }
  });

  await check("断网那一下系统给了错的代理（PAC 下载不到时 Windows 退回手动代理）：没连上就重新问，连上的答案留着用", async () => {
    useProxy(null);
    const open = await startProxy(hub.port, null);
    const dead = `http://127.0.0.1:${await freePort()}`;
    const answers = [dead, `http://127.0.0.1:${open.port}`];
    let asked = 0;
    setSystemProxyReaderForTests(async () => ({ platform: "测试", http: null, https: null, bypass: [], unsupported: [], autoConfig: true }));
    setAutoProxyAskerForTests(async () => answers[Math.min(asked++, answers.length - 1)]!);
    try {
      const error = await openHubSocket("https://hub.test", { ca, timeoutMs: 5_000 }).then(() => null, (e: unknown) => e);
      assert.match(describeHubNetError(error), /^连不上代理 .*（ECONNREFUSED）/);
      for (let dial = 0; dial < 2; dial++) (await openHubSocket("https://hub.test", { ca, timeoutMs: 5_000 })).destroy();
      assert.equal(asked, 2, "失败后重问一次；连上之后的拨号用缓存");
    } finally {
      setAutoProxyAskerForTests();
      setSystemProxyReaderForTests();
      open.close();
    }
  });
} finally {
  for (const started of locals) await started.stop();
  proxy.close();
  await hub.stop();
  cleanup();
}

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exit(1);
}
console.log("\n全部通过");
process.exit(0);
