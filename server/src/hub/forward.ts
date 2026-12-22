// 经隧道转发（docs/hub.md 第 3 节「本机 Navi 只回数据」）：浏览器 → Hub → 本机这一来一回上的两道闸，
// 外加两种发请求的方式 —— 把浏览器的请求整段转过去（forwardToTunnel），和 Hub 自己问本机一句话
// （tunnelExchange：心跳时问版本、发页面前取页面文档、告诉本机「Hub 上有没有你这份前端」）。
//
// 两道闸：
//  · 去程：浏览器带的凭证一律不转。本机只认「这条隧道绑的是谁」，不认请求里的任何身份字节。
//  · 回程：本机回来的东西只当数据。浏览器里能以本站身份执行的只有 Hub 自己发的页面代码，本机回的
//    HTML / SVG / JS 要么被 CSP sandbox 关进不透明源，要么只能下载（guardResponseHeaders）。
import http2, { type ClientHttp2Session, type ClientHttp2Stream, type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http2";
import { Readable } from "node:stream";
import { HUB_FORWARD_HEADERS, stripHubMachine } from "@navi/shared/hub";
import { NAVI_HEADERS, headerNameGenerations, type NaviHeaderName } from "@navi/shared/http-headers";

const { NGHTTP2_CANCEL } = http2.constants;

/** 逐跳头（HTTP/2 上本来就不许带）、凭证、转发链。 */
const DROP_REQUEST = new Set([
  "connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "host", "http2-settings",
  "cookie", "authorization", "proxy-authorization",
  "forwarded", "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "x-forwarded-port", "x-real-ip",
]);

/**
 * 我方头里**代表身份或指名对象**的那几个，两代名字都去掉：agent 回合凭证、宿主机运维凭证、设置令牌只在
 * 本机上有意义，浏览器经 Hub 带来的一定是伪造的；实例号是「这个页面认过哪一份 navi」，经 Hub 不成立。
 * Hub 自己要加的 `x-navi-hub-*` 也在这里先抹掉，免得浏览器伪造一份。本机按「Hub 来源」再拒一道（6.2）。
 */
const DROP_NAVI: NaviHeaderName[] = [
  NAVI_HEADERS.sourceTaskId, NAVI_HEADERS.turnToken, NAVI_HEADERS.directionToken, NAVI_HEADERS.hostToken,
  NAVI_HEADERS.instance, "x-navi-setup-token",
];
const DROP_NAVI_NAMES = new Set(DROP_NAVI.flatMap(headerNameGenerations));
const isHubHeader = (key: string): boolean => headerNameGenerations("x-navi-hub-").some((prefix) => key.startsWith(prefix));

export function forwardableRequestHeaders(headers: Headers): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  headers.forEach((value, key) => {
    const name = key.toLowerCase();
    if (DROP_REQUEST.has(name) || DROP_NAVI_NAMES.has(name) || isHubHeader(name) || name.startsWith(":")) return;
    out[name] = value;
  });
  return out;
}

const DROP_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "set-cookie", "set-cookie2", "proxy-connection"]);

/**
 * 能内联展示的类型。其余一律按附件下载，浏览器不会把它当成本站的页面或脚本执行。SVG、HTML、XML、JS
 * 都不在里面；`<img src>` 引用不受影响，浏览器对子资源会忽略 Content-Disposition。
 */
const INLINE_SAFE = [
  /^application\/json\b/, /^application\/x-ndjson\b/, /^text\/event-stream\b/, /^text\/plain\b/,
  /^image\/(png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)\b/, /^video\//, /^audio\//, /^application\/pdf\b/,
];

/** 给本机回来的响应套上的 CSP：对 fetch / EventSource 读 JSON 和 SSE 没有任何影响，被当成文档打开时落进不透明源。 */
export const FORWARDED_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";

/**
 * 本机给的 CSP 能不能确定把文档关进不透明源。照浏览器解析 CSP 的语法逐条认（CSP3 §2.2）：一个头里逗号分开
 * 的是几份各自生效的策略，策略里分号分开的是指令，指令名是第一个空白之前那一段、不分大小写，同一份策略里
 * 同名指令只认第一条。要至少有一条名字**恰好**是 `sandbox` 的指令，而且哪一份策略的 sandbox 都不带
 * `allow-same-origin`。`sandbox-foo`、`sandbox.x` 这类浏览器不认的指令不算 —— 拿「文字里像有 sandbox」去推断
 * 浏览器已经隔离，会把本机的页面以 Hub 的源放出来。认不准就不算，由闸套上 Hub 自己的策略。
 */
export function opaqueBySandbox(csp: string): boolean {
  let sandboxed = false;
  for (const policy of csp.split(",")) {
    const seen = new Set<string>();
    for (const directive of policy.split(";")) {
      // 只去 ASCII 空白，和浏览器一致：`\u00a0sandbox` 浏览器不认，这里也不能认。
      const [name, ...tokens] = directive.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "").split(/[\t\n\f\r ]+/);
      const key = (name ?? "").toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (key !== "sandbox") continue;
      if (tokens.some((token) => token.toLowerCase() === "allow-same-origin")) return false;
      sandboxed = true;
    }
  }
  return sandboxed;
}

/**
 * 回程那道闸。唯一的例外：本机自己已经给了有效的 `sandbox`、且没有 `allow-same-origin` 的文档原样放行
 * （opaqueBySandbox）—— agent 产出的 HTML 页（`/api/tasks/:id/page/:token/*`）本来就设计成在不透明源里跑。
 * `x-navi-web-hash` 原样放行：页面靠它知道本机换了版（5.1 第 4 条）。
 */
export function guardResponseHeaders(raw: IncomingHttpHeaders): Headers {
  const out = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith(":") || DROP_RESPONSE.has(key) || value === undefined) continue;
    for (const one of Array.isArray(value) ? value : [value]) out.append(key, String(one));
  }
  out.set("x-content-type-options", "nosniff");
  if (opaqueBySandbox(out.get("content-security-policy") ?? "")) return out;
  out.set("content-security-policy", FORWARDED_CSP);
  const type = (out.get("content-type") ?? "").toLowerCase();
  if (!INLINE_SAFE.some((re) => re.test(type))) {
    const name = /filename\*?=([^;]+)/i.exec(out.get("content-disposition") ?? "")?.[1];
    out.set("content-disposition", name ? `attachment; filename=${name}` : "attachment");
  }
  return out;
}

export type TunnelTarget = {
  session: ClientHttp2Session;
  userId: string;
  userName: string;
  /** 有人要用这条隧道：它要是一阵没回过话，先探一下（tunnel-registry.ts）。 */
  suspect(): void;
  /** 本机刚回了话（一条响应头到了）：和 PING 回了一样算数，省得每个请求都再探一次。 */
  alive(): void;
};

export function tunnelRequestHeaders(target: TunnelTarget, method: string, path: string, headers: OutgoingHttpHeaders): OutgoingHttpHeaders {
  return {
    ...headers,
    ":method": method,
    ":path": path,
    ":scheme": "http",
    ":authority": "navi-local",
    [HUB_FORWARD_HEADERS.userId]: target.userId,
    [HUB_FORWARD_HEADERS.userName]: encodeURIComponent(target.userName),
  };
}

/** 等响应头。流在那之前出错或被关掉就算转发失败。 */
function responseOf(stream: ClientHttp2Stream): Promise<IncomingHttpHeaders> {
  return new Promise((resolve, reject) => {
    stream.once("response", resolve);
    stream.once("error", reject);
    stream.once("close", () => reject(new Error(`stream closed (${stream.rstCode})`)));
  });
}

/**
 * 把 HTTP/2 流包成 Response 的正文。浏览器先走了（关页面、EventSource 断开）时 node-server 会 cancel 它：
 * 这里把那条流 RST 掉，本机那头的 SSE 订阅才会释放（原型实测）。按需拉取，背压一路传到本机。
 */
function webBody(stream: ClientHttp2Stream): ReadableStream<Uint8Array> {
  let done = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      stream.on("data", (chunk: Buffer) => {
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        if ((controller.desiredSize ?? 1) <= 0) stream.pause();
      });
      stream.once("end", () => { done = true; controller.close(); });
      stream.once("error", (error) => { if (!done) { done = true; controller.error(error); } });
      stream.once("close", () => { if (!done) { done = true; controller.error(new Error("隧道上的这条流被关掉了")); } });
      stream.pause();
    },
    pull() {
      stream.resume();
    },
    cancel() {
      done = true;
      if (!stream.closed) stream.close(NGHTTP2_CANCEL);
    },
  }, { highWaterMark: 16 });
}

const unreachable = (detail: string): Response =>
  Response.json({ error: `转发到你的 Navi 时连接断了（${detail}）` }, { status: 502 });

/** 预览（preview-host.ts、preview-open.ts）和普通转发不一样的几处。不给就是普通转发。 */
export type ForwardOptions = {
  /** 转给本机的 `路径?查询`。缺省是原样、剥掉机器编号。 */
  path?: string;
  /** 转给本机的请求头。缺省过 forwardableRequestHeaders 那道闸。 */
  headers?: OutgoingHttpHeaders;
  /** 回程那道闸。 */
  guard?: (raw: IncomingHttpHeaders) => Headers;
  /** 转不过去时回什么。 */
  failed?: (detail: string) => Response;
  /** 隧道上的这条流开了。 */
  opened?: (stream: ClientHttp2Stream) => void;
};

/** 把浏览器的这个请求整段转给本机。调用方已经认过来路、取到了此刻能用的隧道。 */
export async function forwardToTunnel(target: TunnelTarget, request: Request, options: ForwardOptions = {}): Promise<Response> {
  const failed = options.failed ?? unreachable;
  target.suspect();
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const bodyless = method === "GET" || method === "HEAD" || !request.body;
  let stream: ClientHttp2Stream;
  try {
    // 机器编号是给 Hub 挑机器用的，到这里已经用完：剥掉再转，本机的业务路由看不到它。
    stream = target.session.request(tunnelRequestHeaders(target, method, options.path ?? url.pathname + stripHubMachine(url.search), options.headers ?? forwardableRequestHeaders(request.headers)), { endStream: bodyless });
    options.opened?.(stream);
  } catch (error) {
    return failed((error as NodeJS.ErrnoException).code ?? (error as Error).message);
  }
  if (!bodyless) {
    const upload = Readable.fromWeb(request.body as import("node:stream/web").ReadableStream<Uint8Array>);
    upload.on("error", () => { if (!stream.closed) stream.close(NGHTTP2_CANCEL); });
    upload.pipe(stream);
  }
  let head: IncomingHttpHeaders;
  try {
    head = await responseOf(stream);
  } catch (error) {
    return failed((error as NodeJS.ErrnoException).code ?? (error as Error).message);
  }
  target.alive();
  const status = Number(head[":status"]);
  const empty = method === "HEAD" || [204, 205, 304].includes(status);
  if (empty) stream.close();
  return new Response(empty ? null : webBody(stream), { status, headers: (options.guard ?? guardResponseHeaders)(head) });
}

export type TunnelExchange = { status: number; headers: IncomingHttpHeaders; body: Buffer };

/**
 * Hub 自己问本机一句话，整份读回来。超时就放弃（页面文档等不起，心跳更不能被一句卡住）。正文有上限：
 * 这几条都是小 JSON 或一份 index.html。
 */
export function tunnelExchange(
  target: TunnelTarget,
  input: { method: "GET" | "POST"; path: string; headers?: OutgoingHttpHeaders; body?: string; timeoutMs: number; maxBytes?: number },
): Promise<TunnelExchange> {
  const maxBytes = input.maxBytes ?? 4 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    let stream: ClientHttp2Stream;
    try {
      stream = target.session.request(tunnelRequestHeaders(target, input.method, input.path, input.headers ?? {}), { endStream: input.body === undefined });
    } catch (error) {
      reject(error);
      return;
    }
    const timer = setTimeout(() => {
      stream.close(NGHTTP2_CANCEL);
      reject(new Error(`本机 ${input.timeoutMs}ms 没回 ${input.path}`));
    }, input.timeoutMs);
    if (input.body !== undefined) stream.end(input.body);
    const chunks: Buffer[] = [];
    let size = 0;
    let headers: IncomingHttpHeaders = {};
    stream.once("response", (h) => { headers = h; target.alive(); });
    stream.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        clearTimeout(timer);
        stream.close(NGHTTP2_CANCEL);
        reject(new Error(`本机回的 ${input.path} 超过 ${maxBytes} 字节`));
        return;
      }
      chunks.push(chunk);
    });
    stream.once("end", () => {
      clearTimeout(timer);
      resolve({ status: Number(headers[":status"] ?? 0), headers, body: Buffer.concat(chunks) });
    });
    stream.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
}
