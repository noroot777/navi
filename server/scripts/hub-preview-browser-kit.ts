// 真浏览器验经 Hub 的预览共用（test-hub-preview-browser.ts、test-hub-preview-posted.ts）：真 Hub + 真本机 Navi + 一个开着预览的任务，
// 前面一台 https 反代把主域名和预览域名都转给 Hub（和 nginx 一样），父页面用工作台那个 iframe 的 sandbox 和同一个打开地址。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { chromium, type BrowserContext } from "playwright-core";
import { chromeLaunchOptions } from "../../web/scripts/chrome-path.mjs";
import { bindLocal, startLocalNavi, writeWebRoot } from "./hub-local-kit.js";
import { placePreview, releaseHolders, type App, type Sibling } from "./hub-preview-kit.js";
import { bearer, cleanup, http, scratch, startHub } from "./hub-test-kit.js";

/** 工作台里那个 iframe 的 sandbox，从源码里读，改了这里跟着变。 */
const SANDBOX = /sandbox="([^"]+)"/.exec(readFileSync(new URL("../../web/src/preview-workspace/PreviewWorkspace.tsx", import.meta.url), "utf8"))![1]!;
/** 明文、又不是 localhost 的一个名字，和从局域网打开一样收不到 `Sec-Fetch-*`。只在这个浏览器里解析到本机。 */
const LAN_HOST = "navi.lan";

const listen = (server: Pick<Server, "listen" | "address">): Promise<number> =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

/** 把请求和 WebSocket 升级原样转到 `port`。 */
function forwardTo(front: Pick<Server, "on">, port: number, extra: Record<string, string>, own?: (path: string) => string | null): void {
  const upstream = (req: IncomingMessage) => request({ host: "127.0.0.1", port, path: req.url, method: req.method, agent: false, headers: { ...req.headers, ...extra } });
  front.on("request", (req, res) => {
    const page = own?.(req.url!);
    if (page) { res.writeHead(200, { "content-type": "text/html" }); return void res.end(page); }
    const out = upstream(req);
    out.on("response", (reply) => { res.writeHead(reply.statusCode!, reply.headers); reply.pipe(res); });
    out.on("error", () => res.destroy());
    req.pipe(out);
  });
  front.on("upgrade", (req: IncomingMessage, socket: Socket) => {
    socket.on("error", () => {});
    const out = upstream(req);
    out.on("error", () => socket.destroy());
    out.on("response", () => socket.destroy());
    out.on("upgrade", (reply, back, head) => {
      const lines = reply.rawHeaders.reduce((text, part, i) => text + part + (i % 2 ? "\r\n" : ": "), "");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines}\r\n`);
      if (head.length) socket.write(head);
      back.on("error", () => socket.destroy());
      back.pipe(socket).pipe(back);
    });
    out.end();
  });
}

const framing = (src: string): string => `<!doctype html><iframe name="preview" style="width:900px;height:500px" sandbox="${SANDBOX}" referrerpolicy="no-referrer" src="${src}"></iframe>`;

/** 一种打开预览的来路。`parent`、`top` 给的都是一张新凭证：装着 iframe 的父页面、直接在窗口里打开的地址。 */
export type Entrance = { name: string; origin: string; parent(): Promise<string>; top(): Promise<string> };

export type Stage = {
  local: Awaited<ReturnType<typeof startLocalNavi>>;
  hub: Entrance; localhost: Entrance; lan: Entrance;
  /** 一个新的浏览器环境；`signedIn` = 登录着 Hub。 */
  person(signedIn: boolean): Promise<BrowserContext>;
};

/** `app`：被预览的应用，还没监听；`siblings`：同一份预览里的别的服务。跑完 `run` 全部收掉。 */
export async function onStage(app: Server, run: (stage: Stage) => Promise<void>, siblings: Sibling[] = []): Promise<void> {
  const closers: Array<() => unknown> = [cleanup];
  const serverCloser = (server: Pick<Server, "closeAllConnections" | "close">) => () => { server.closeAllConnections(); server.close(); };
  try {
    const appPort = await listen(app);
    closers.push(serverCloser(app));
    const gitOpenssl = join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "openssl.exe");
    execFileSync(process.platform === "win32" && existsSync(gitOpenssl) ? gitOpenssl : "openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "tls.key", "-out", "tls.pem", "-days", "2", "-subj", "/CN=navi.localhost",
    ], { cwd: scratch, stdio: "pipe" });
    const hub = await startHub("browser-hub");
    closers.push(() => hub.stop());
    const webRoot = join(scratch, "browser-web");
    writeWebRoot(webRoot, "0.9.0", "browser");
    const local = await startLocalNavi("browser-local", webRoot);
    closers.push(() => local.stop(), releaseHolders);
    const options = await chromeLaunchOptions();
    const browserServer = await chromium.launchServer({ ...options, args: [...(options.args ?? []), `--host-resolver-rules=MAP ${LAN_HOST} 127.0.0.1`] });
    closers.push(() => browserServer.kill());
    const browser = await chromium.connect(browserServer.wsEndpoint());

    const taskId = await placePreview("browser-local", local, { port: appPort } as App, siblings);
    const code = (await http(hub.port, "POST", "/api/hub/bind-code", { headers: bearer(hub.adminKey) })).json().code;
    const machine = ((await bindLocal(local, hub.url, code)).fingerprint as string).slice(0, 8);
    await local.waitHub((h) => h?.state === "connected", "隧道连上", 30_000);

    const front = createTlsServer({ key: readFileSync(join(scratch, "tls.key")), cert: readFileSync(join(scratch, "tls.pem")) });
    const viaHub = `/api/tasks/${taskId}/preview/open/web?machine=${machine}`;
    forwardTo(front, hub.port, { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9" }, (path) => (path === "/parent" ? framing(viaHub) : null));
    const port = await listen(front);
    closers.push(serverCloser(front));
    const main = `https://navi.localhost:${port}`;
    const origin = `https://preview.navi.localhost:${port}`;
    const set = await http(hub.port, "PATCH", "/api/hub/settings", { headers: bearer(hub.adminKey), body: { previewUrl: origin } });
    assert.equal(set.status, 200, set.text);
    const login = await http(hub.port, "POST", "/api/auth/login", { body: { key: hub.adminKey } });
    const [name, value] = [login.headers["set-cookie"]!].flat()[0]!.split(";")[0]!.split("=") as [string, string];

    // 直接打到本机的两种来路。凭证由本机上的机主开，地址拿到哪都能看（preview-access.ts），所以不用再登录。
    const plain = createServer();
    forwardTo(plain, local.port, {}, (path) => (path.startsWith("/parent?") ? framing(decodeURIComponent(path.slice(8))) : null));
    const plainPort = await listen(plain);
    closers.push(serverCloser(plain));
    const direct = (label: string, host: string): Entrance => {
      const base = `http://${host}:${plainPort}`;
      const grant = async () => (await local.call("GET", `/api/tasks/${taskId}/preview/open/web`)).headers.location as string;
      return { name: label, origin: base, top: async () => base + await grant(), parent: async () => `${base}/parent?${encodeURIComponent(await grant())}` };
    };

    await run({
      local,
      hub: { name: "经 Hub", origin, top: async () => main + viaHub, parent: async () => `${main}/parent` },
      localhost: direct("在本机打开", "localhost"),
      lan: direct("从局域网打开（明文）", LAN_HOST),
      async person(signedIn) {
        const context = await browser.newContext({ ignoreHTTPSErrors: true });
        if (signedIn) await context.addCookies([{ name, value, url: main, httpOnly: true, secure: true, sameSite: "Lax" }]);
        return context;
      },
    });
  } finally {
    for (const close of closers.reverse()) await close();
  }
}
