// 回归用的假本机（test:hub-tunnel、test:hub-machines、test:hub-web-pages 起它当子进程）：用正式的拨号原语（hub/tunnel-dial.ts）
// 连上 Hub，在隧道上当 HTTP/2 服务端，只回测试用得到的几条接口。断了自己重连（不做退避，测试要快）。
//
// 环境变量：HUB_URL、LOCAL_SIGN_HOST（经中间层拨号时签 Hub 的公网主机名）、LOCAL_KEY_FILE（ed25519 私钥 PEM）、LOCAL_STATE（JSON：{version, webHash}，每次现读，
// 改它就是「重新构建、不重启」；可选的 token 字段原样当页面凭据，测 Hub 盖进去时转不转义；statusFail 为
// true 时 POST /api/hub/status 回 500，测 Hub 会不会重试；statusHold 为 true 时扣住下一条状态通知，等后一条
// 处理完才处理它，复现「本机处理完成的先后和发出先后不同」；statusDropAck 为 true 时照常采用、但不回执、直接
// 掐断那条流，复现「本机采用了，回执丢了」）、TRANSPORT（upgrade | ws | auto）、LOCAL_NAME。
// stdout 每行一条 JSON 事件：connected / dial-failed / disconnected / status（采用了 Hub 发来的一条状态通知）/
// status-stale（收到了、比已采用的旧，没采用）/ status-held（被扣住的那条）/ status-refused（statusFail 时回了
// 500 的那几次）/ status-ack-dropped（statusDropAck 时掐掉回执的那几次）。
//
// 状态通知照 shared/src/hub.ts HubWebStatus 的约定收：只采用当前隧道会话上序号更大的，回执报已采用的号。
import http2, { type Http2ServerRequest, type Http2ServerResponse } from "node:http2";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { dialHubTunnel, serveTunnel, TunnelDialError, type TunnelTransport } from "../src/hub/tunnel-dial.js";

const env = process.env;
const privateKey = createPrivateKey(readFileSync(env.LOCAL_KEY_FILE!, "utf8"));
const publicKey = createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64");
const name = env.LOCAL_NAME ?? "local";
const mode = (env.TRANSPORT ?? "auto") as TunnelTransport | "auto";
const state = (): { version: string; webHash: string; token?: string; statusFail?: boolean; statusHold?: boolean; statusDropAck?: boolean } => JSON.parse(readFileSync(env.LOCAL_STATE!, "utf8"));
const emit = (event: Record<string, unknown>): void => { process.stdout.write(`${JSON.stringify({ t: Date.now(), ...event })}\n`); };

let openSse = 0;
/** 当前这条隧道会话，和它上面已采用的最大状态通知号。 */
let current: { session: unknown; seq: number; status: unknown } = { session: null, seq: 0, status: null };
/** statusHold 扣住的那一条：等下一条处理完再处理。 */
let held: (() => void) | null = null;
let tokens = 0;
let transport: TunnelTransport = mode === "ws" ? "ws" : "upgrade";

function app(req: Http2ServerRequest, res: Http2ServerResponse): void {
  const url = new URL(req.url, "http://local");
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "x-navi-web-hash": state().webHash, ...headers });
    res.end(JSON.stringify(body));
  };
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([key]) => !key.startsWith(":")));
  switch (`${req.method} ${url.pathname}`) {
    case "GET /":
      // 本机的页面文档：Hub 只该从这里抬下凭据和指纹那两个 meta，文档里的脚本一个字都不能到浏览器。
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><meta name="navi-human-action-token" content="${state().token ?? `tok-${name}.${++tokens}`}">` +
        `<meta name="navi-web-hash" content="${state().webHash}"></head><body><script>window.LOCAL_CODE_RAN=1</script></body></html>`);
      return;
    case "GET /api/health":
      return json(200, { ok: true, local: name, version: state().version, openSse, transport, hubStatus: current.status });
    case "GET /api/headers":
      return json(200, { headers, url: req.url, local: name });
    case "GET /api/hub/identity":
      return json(200, state());
    case "POST /api/hub/status": {
      let text = "";
      req.on("data", (chunk) => { text += chunk; });
      req.on("end", () => {
        const body = JSON.parse(text);
        if (state().statusFail) { emit({ ev: "status-refused", body }); json(500, { error: "故意失败" }); return; }
        const handle = () => {
          if (req.stream.session !== current.session || !(body.seq > current.seq)) emit({ ev: "status-stale", body, appliedSeq: current.seq });
          else {
            current = { ...current, seq: body.seq, status: body };
            emit({ ev: "status", body });
          }
          if (state().statusDropAck) {
            emit({ ev: "status-ack-dropped", body, appliedSeq: current.seq });
            req.stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
            return;
          }
          json(200, { appliedSeq: req.stream.session === current.session ? current.seq : 0 });
        };
        if (state().statusHold && !held) {
          held = handle;
          emit({ ev: "status-held", body });
          return;
        }
        handle();
        const later = held;
        held = null;
        later?.();
      });
      return;
    }
    case "POST /api/echo": {
      const hash = createHash("sha256");
      let bytes = 0;
      req.on("data", (chunk: Buffer) => { bytes += chunk.length; hash.update(chunk); });
      req.on("end", () => json(200, { bytes, sha256: hash.digest("hex") }));
      return;
    }
    case "GET /api/events": {
      openSse++;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("retry: 2000\n\n");
      let n = 0;
      const timer = setInterval(() => res.write(`data: ${JSON.stringify({ n: ++n, ts: Date.now() })}\n\n`), Number(url.searchParams.get("every") ?? 500));
      let closed = false;
      res.on("close", () => { if (closed) return; closed = true; clearInterval(timer); openSse--; });
      return;
    }
    case "GET /api/slow":
      setTimeout(() => json(200, { waited: true }), Number(url.searchParams.get("ms") ?? 300));
      return;
    case "GET /api/evil.html":
      res.writeHead(200, { "content-type": "text/html", "set-cookie": "navi_session=stolen; Path=/" });
      res.end("<script>fetch('/api/headers')</script>");
      return;
    case "GET /api/evil.svg":
      res.writeHead(200, { "content-type": "image/svg+xml" });
      res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
      return;
    case "GET /api/sandboxed-page":
      res.writeHead(200, { "content-type": "text/html", "content-security-policy": "sandbox allow-scripts" });
      res.end("<p>agent 产出的页面</p>");
      return;
    case "GET /api/csp-page":
      // 本机回一份带指定 CSP 的页面：测 Hub 认不认得出真正的 sandbox。
      res.writeHead(200, { "content-type": "text/html", "content-security-policy": url.searchParams.get("csp") ?? "" });
      res.end("<script>fetch('/api/auth/state')</script>");
      return;
    case "POST /api/goaway":
      // 本机这一头发 GOAWAY：会话不再接新流，已经开着的 SSE 照样在传。
      json(200, { ok: true });
      setImmediate(() => req.stream.session?.goaway());
      return;
    case "GET /api/photo.png":
      res.writeHead(200, { "content-type": "image/png" });
      res.end(Buffer.from("89504e470d0a1a0a", "hex"));
      return;
    default:
      return json(404, { error: "not found", path: url.pathname });
  }
}

const server = http2.createServer({ settings: { enablePush: false, initialWindowSize: 4 * 1024 * 1024 } }, app);

async function connectOnce(): Promise<string> {
  const { version, webHash } = state();
  const tunnel = await dialHubTunnel({
    hubUrl: env.HUB_URL!, hubHost: env.LOCAL_SIGN_HOST || undefined, transport, publicKey, version, webHash,
    sign: (canonical) => sign(null, Buffer.from(canonical), privateKey).toString("base64"),
  });
  const session = serveTunnel(server, tunnel);
  current = { session, seq: 0, status: null };
  emit({ ev: "connected", transport, account: tunnel.account });
  return new Promise((resolve) => {
    session.once("close", () => resolve("close"));
    session.once("error", (error) => resolve(`error: ${error.message}`));
  });
}

for (;;) {
  try {
    emit({ ev: "disconnected", why: await connectOnce() });
  } catch (error) {
    const dial = error instanceof TunnelDialError ? error : null;
    emit({ ev: "dial-failed", transport, error: (error as Error).message, refused: dial?.refused ?? false, fallback: dial?.fallback ?? false });
    if (dial?.fallback && mode === "auto" && transport === "upgrade") {
      transport = "ws";
      continue;
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
}
