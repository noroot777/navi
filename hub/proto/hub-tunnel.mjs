// Hub 侧的隧道:接受本机拨进来的长连接,在上面以 **HTTP/2 客户端** 身份向本机发请求。
//
// 方向是反的 —— 连接是本机主动拨出的(和连飞书长连接一个道理:本机不开监听端口、不碰
// 路由器和防火墙),但请求是 Hub 发给本机的。所以连接建好以后,Hub 用 http2.connect 的
// createConnection 把这条 socket 当成「到本机的连接」,本机那头用 http2 server 的
// emit('connection') 接住。一条连接上多路复用:普通请求、SSE 长流、大文件上传互不阻塞。
import http2 from "node:http2";
import { randomBytes } from "node:crypto";
import { acceptKeyFor, wsDuplex } from "./ws.mjs";
import { fingerprintOf, tunnelCanonical, verifyWith } from "./identity.mjs";

const { NGHTTP2_CANCEL } = http2.constants;

/** 逐跳头与凭证:浏览器 → 本机方向一律不带。本机只认「这条隧道绑的是谁」,不认请求里的任何身份字节。 */
const DROP_REQUEST = new Set([
  "connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "host",
  "cookie", "authorization", "forwarded", "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "x-real-ip",
]);
const DROP_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "set-cookie", "set-cookie2"]);

/** 允许内联展示的类型。其余一律按附件下载,浏览器不会把它当成本站的页面或脚本执行。 */
const INLINE_SAFE = [
  /^application\/json\b/, /^application\/x-ndjson\b/, /^text\/event-stream\b/, /^text\/plain\b/,
  /^image\/(png|jpeg|gif|webp|avif|x-icon)\b/, /^video\//, /^audio\//, /^application\/pdf\b/,
];

/**
 * 核心规则在这里落实:本机回来的东西只当数据。浏览器里能以本站身份执行的只有 Hub 自己发的
 * 页面代码,本机回的 HTML/SVG/JS 要么被 CSP sandbox 关进不透明源,要么只能下载。
 * 例外只有一种:本机自己已经给了 `sandbox`(且没有 allow-same-origin)的文档 —— 比如 agent
 * 产出的 HTML 页、预览 —— 它们本来就设计成在不透明源里跑,Hub 核过之后原样放行。
 */
export function guardResponseHeaders(raw) {
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith(":") || DROP_RESPONSE.has(k)) continue;
    out[k] = v;
  }
  out["x-content-type-options"] = "nosniff";
  const type = String(out["content-type"] ?? "").toLowerCase();
  const localCsp = String(out["content-security-policy"] ?? "");
  const sandboxed = /(^|;)\s*sandbox\b/.test(localCsp) && !/allow-same-origin/.test(localCsp);
  if (sandboxed) return out;
  out["content-security-policy"] = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
  if (!INLINE_SAFE.some((re) => re.test(type))) {
    const name = /filename\*?=([^;]+)/i.exec(String(out["content-disposition"] ?? ""))?.[1];
    out["content-disposition"] = name ? `attachment; filename=${name}` : "attachment";
  }
  return out;
}

export class TunnelRegistry {
  /**
   * @param store  { bindingOf(fingerprint), noteSeen(userId, info) }
   * @param opts   { publicHost, pingIntervalMs, pingTimeoutMs, log }
   */
  constructor(store, opts) {
    this.store = store;
    this.opts = opts;
    this.byUser = new Map();
    this.nonces = new Map();
    setInterval(() => this.revalidate(), 2_000).unref();
  }

  /**
   * 一条活动隧道能用的前提:它那台机器的指纹**此刻**仍绑在这个账号上、账号仍启用。只在握手时
   * 查一次不够 —— 解绑、换绑(换电脑,或同一台机器改绑到别的账号)、停用账号都发生在连接建立
   * 之后。所以每次取用都复核,不成立就当场断开;不靠哪条撤销路径记得顺手关连接。
   */
  online(userId) {
    const entry = this.byUser.get(userId);
    if (!entry) return null;
    if (this.store.bindingOf(entry.fingerprint)?.userId !== userId) {
      this.revoke(entry, "binding-revoked");
      return null;
    }
    return entry;
  }

  /** 全部复核一遍。定时跑:管理命令在另一个进程里解绑时,没人来访问也要及时断开、更新在线状态。 */
  revalidate() {
    for (const userId of [...this.byUser.keys()]) this.online(userId);
  }

  revoke(entry, why) {
    if (this.byUser.get(entry.userId) === entry) {
      this.byUser.delete(entry.userId);
      this.store.noteSeen(entry.userId, { version: entry.version, webHash: entry.webHash, online: false });
      this.opts.log({ ev: "tunnel-revoked", userId: entry.userId, id: entry.id, why });
    }
    entry.session.destroy();
  }

  count() {
    return this.byUser.size;
  }

  /** 握手校验。返回 { binding, info } 或 { error }。 */
  verifyHandshake(req) {
    const h = req.headers;
    const publicKey = String(h["x-navi-machine"] ?? "");
    const ts = String(h["x-navi-ts"] ?? "");
    const nonce = String(h["x-navi-nonce"] ?? "");
    const sig = String(h["x-navi-sig"] ?? "");
    const version = String(h["x-navi-version"] ?? "");
    const webHash = String(h["x-navi-web-hash"] ?? "");
    if (!publicKey || !ts || !nonce || !sig) return { error: "缺少机器身份" };
    // 版本号和页面指纹是本机给的数据,要进提示页和产物查找:先卡形状,再谈别的。
    if (!/^[0-9A-Za-z.+-]{1,64}$/.test(version) || !/^[0-9a-f]{64}$/.test(webHash)) return { error: "版本信息形状不对" };
    const binding = this.store.bindingOf(fingerprintOf(publicKey));
    if (!binding) return { error: "这台机器没有绑定到任何账号" };
    if (Math.abs(Date.now() - Number(ts)) > 120_000) return { error: "时间戳超出窗口(本机时钟不准?)" };
    const now = Date.now();
    for (const [n, exp] of this.nonces) if (exp < now) this.nonces.delete(n);
    if (this.nonces.has(nonce)) return { error: "重放的握手" };
    // 签名里的主机名用 Hub 自己配置的公网名,不用请求里的 Host:后者由前面的反代决定,不可信也不稳定。
    const hubHost = this.opts.publicHost;
    if (!verifyWith(publicKey, tunnelCanonical({ hubHost, ts, nonce, version, webHash }), sig)) return { error: "签名验不过" };
    this.nonces.set(nonce, now + 300_000);
    return { binding, info: { version, webHash, fingerprint: fingerprintOf(publicKey) } };
  }

  /** server.on('upgrade') 的处理。路径不是隧道就返回 false,交给别人。 */
  handleUpgrade(req, socket, head) {
    const path = new URL(req.url, "http://x").pathname;
    const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
    let transport;
    if (path === "/_hub/tunnel" && upgrade === "navi-tunnel/1") transport = "upgrade";
    else if (path === "/_hub/tunnel-ws" && upgrade === "websocket" && req.headers["sec-websocket-key"]) transport = "ws";
    else return false;
    const checked = this.verifyHandshake(req);
    if (checked.error) {
      const body = Buffer.from(checked.error);
      socket.end(`HTTP/1.1 401 Unauthorized\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
      this.opts.log({ ev: "tunnel-refused", transport, reason: checked.error });
      return true;
    }
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15_000);
    let stream;
    if (transport === "ws") {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n" +
        `sec-websocket-accept: ${acceptKeyFor(req.headers["sec-websocket-key"])}\r\n\r\n`,
      );
      stream = wsDuplex(socket, { mask: false, head });
    } else {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: navi-tunnel/1\r\nconnection: Upgrade\r\n\r\n");
      if (head?.length) socket.unshift(head);
      // http.Server 交出来的 socket 是 allowHalfOpen 的:对端 FIN 之后它不会自己关,HTTP/2 会话
      // 也就一直以为连着,要等心跳超时才发现。对端说完了就是断了,当场收掉。
      socket.on("end", () => socket.destroy());
      stream = socket;
    }
    this.attach(checked.binding.userId, stream, { ...checked.info, transport });
    return true;
  }

  attach(userId, stream, info) {
    const session = http2.connect("http://navi-local.invalid", {
      createConnection: () => stream,
      settings: { enablePush: false, initialWindowSize: 4 * 1024 * 1024 },
    });
    session.on("connect", () => session.setLocalWindowSize(16 * 1024 * 1024));
    const id = randomBytes(4).toString("hex");
    const entry = { id, userId, session, ...info, connectedAt: Date.now() };
    const old = this.byUser.get(userId);
    this.byUser.set(userId, entry);
    // 同一个账号新连上来就顶掉旧的:旧的多半是网络切换后半死的那条,留着只会吞请求。
    if (old) old.session.destroy();
    this.store.noteSeen(userId, { ...info, online: true });
    this.opts.log({ ev: "tunnel-up", userId, id, transport: info.transport, version: info.version });

    // 心跳:隔一段 ping 一次,超时没回就判死。TCP keepalive 太慢(分钟级),也穿不过有的中间盒。
    let waiting = false;
    entry.lastAck = Date.now();
    const ping = (timeoutMs, why) => {
      if (waiting || session.destroyed) return;
      waiting = true;
      const deadline = setTimeout(() => {
        this.opts.log({ ev: "tunnel-ping-timeout", userId, id, why });
        session.destroy();
      }, timeoutMs);
      try {
        session.ping((err) => {
          clearTimeout(deadline);
          waiting = false;
          if (err) session.destroy();
          else entry.lastAck = Date.now();
        });
      } catch {
        clearTimeout(deadline);
        session.destroy();
      }
    };
    const timer = setInterval(() => ping(this.opts.pingTimeoutMs, "interval"), this.opts.pingIntervalMs);
    // 有人要用这条隧道、而它已经有一阵没回过话:立刻用短超时探一次。本机睡着或换了网时,
    // 浏览器那头不至于对着一条半死的连接干等一整轮心跳(最长 25 秒)才看到「不在线」。
    entry.suspect = () => {
      if (Date.now() - entry.lastAck > 5_000) ping(3_000, "on-demand");
    };

    const down = (why) => {
      clearInterval(timer);
      if (this.byUser.get(userId) === entry) {
        this.byUser.delete(userId);
        this.store.noteSeen(userId, { ...info, online: false });
        this.opts.log({ ev: "tunnel-down", userId, id, why });
      }
    };
    session.on("close", () => down("close"));
    session.on("error", (e) => down(`error: ${e.code ?? e.message}`));
    session.on("goaway", () => down("goaway"));
    stream.on?.("error", () => session.destroy());
  }

  /** 把一个浏览器请求转给这个人的本机。不在线时由调用方先挡掉。 */
  forward(entry, req, res, extra = {}) {
    entry.suspect();
    const headers = {
      ":method": req.method,
      ":path": req.url,
      ":scheme": "http",
      ":authority": "navi-local",
    };
    for (const [k, v] of Object.entries(req.headers)) {
      if (DROP_REQUEST.has(k) || k.startsWith("x-navi-hub-") || k.startsWith(":")) continue;
      headers[k] = v;
    }
    Object.assign(headers, extra);
    const bodyless = req.method === "GET" || req.method === "HEAD";
    let stream;
    try {
      stream = entry.session.request(headers, { endStream: bodyless });
    } catch (e) {
      return fail(res, 502, `转发失败:${e.message}`);
    }
    if (!bodyless) req.pipe(stream);
    stream.on("response", (h) => {
      const out = guardResponseHeaders(h);
      out["x-navi-local-web-hash"] = entry.webHash;
      res.writeHead(h[":status"], out);
      if (String(h["content-type"] ?? "").startsWith("text/event-stream")) res.flushHeaders();
      stream.pipe(res);
    });
    stream.on("error", (e) => {
      if (!res.headersSent) fail(res, 502, `转发到你的 Navi 时连接断了(${e.code ?? e.message})`);
      else res.destroy();
    });
    // 浏览器先走了(关页面、EventSource 断开):把那条流取消掉,本机那头的 SSE 订阅才会释放。
    res.on("close", () => {
      if (!stream.closed) stream.close(NGHTTP2_CANCEL);
    });
  }
}

function fail(res, status, error) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error }));
}
