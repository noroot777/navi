// 本机连接器（docs/hub.md 4.1、4.2）：绑了 Hub、开着「允许经 Hub 访问」时，经 443 拨出一条长连接，在上面当
// HTTP/2 **服务端**，Hub 发来的每个请求以「经 Hub 来的机主」身份进进程内的 app.fetch（principal.ts）。本机
// 不开监听端口，所以桌面版默认的 NAVI_LOCAL_ONLY 下照样能用（6.3）。
//
// 握手那一下（签名、升级、交给 HTTP/2 server）在 hub/tunnel-dial.ts，和 Hub 验的那一半是同一份协议。这里管的
// 是「怎么一直连着」，照原型 hub/proto/local.mjs：
//  · 心跳：每 15 秒 PING，10 秒没回判死（TCP keepalive 是分钟级，有的中间盒也穿不过）。
//  · 退避：0.5 秒起翻倍、最长 10 秒、±20% 抖动，免得 Hub 重启后所有本机同一刻扑上去。被 Hub 拒（401）最长 60 秒。
//  · 网卡变化：等待重拨期间网卡地址一变就提前醒来重拨；连着时一变就用 3 秒超时探一次（换了网，旧连接多半已死）。
//  · 睡眠：每 2 秒看一次墙钟，一次跳过 10 秒以上就是刚睡醒，立刻用 3 秒超时探一次。要用墙钟：Linux 和 macOS 的
//    单调时钟在挂起期间都不走，靠定时器迟到判断不出来。
//  · Upgrade 被中间层吃掉（Hub 回 426 或别的非 401）就退到 WebSocket，之后在这个进程里对这台 Hub 一直用它。
//  · 代理和证书（第 9 节 Windows 那一项）：每次拨号前现问该不该走代理、走哪个，信系统证书库，见 hub/outbound.ts。
//
// 收回：解绑、关掉开关、换绑时 `sync()` 把当前会话关掉并从 live 里拿掉，身份闸随即拒掉在途和新到的请求。
// 收紧某一项开关也一样（`sync({ revoke })`）：身份闸只在请求进来那一刻核对开关，已经放进来的长流（事件流、
// 终端输出）不会因为开关变了自己停，所以收紧就换一条新会话，旧会话上所有在途的请求随它结束，重连后照新开关核对。
// 连接器自己收回隧道、或者 Hub 不认这台机器了（拒绝握手、停用过账号）时，经 Hub 签发的预览凭证一并作废
// （preview-access.ts `revokeHubPreviews`，docs/hub.md 13.7）；普通掉线、Hub 重启不作废。
// 只有自用的 Navi 能经 Hub 访问（routes.ts）：实例是多人模式时一律不连。
import http2, { type Http2Server, type Http2ServerRequest, type Http2Session } from "node:http2";
import { getRequestListener } from "@hono/node-server";
import { isHubReportedVersion, type HubLocalHealth, type HubNetFailureKind, type HubTunnelAccount, type HubTunnelState, type HubWebStatus } from "@navi/shared/hub";
import { isWebHash } from "@navi/shared/web-identity";
import { isMultiUser } from "../auth/mode.js";
import { localIdentity, signWithLocalKey } from "../handoff-identity.js";
import { describeHubNetError, hubNetFailure } from "../hub/outbound.js";
import { dialHubTunnel, serveTunnel, TunnelDialError, type TunnelTransport } from "../hub/tunnel-dial.js";
import { networkSignature } from "../network-signature.js";
import { revokeHubPreviews } from "../preview-access.js";
import { previewConnectViaHub } from "../preview-proxy-upgrade.js";
import { currentWebBuild } from "../web-build.js";
import { bindHubPrincipal, markSessionLive, retireSession } from "./principal.js";
import { hubBinding, hubBindingCached, hubLifecycle, UNCHANGED, updateHubBinding, type HubLocalBinding } from "./state.js";

const PING_INTERVAL_MS = 15_000;
const PING_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 3_000;
const CLOCK_TICK_MS = 2_000;
const CLOCK_JUMP_MS = 10_000;
const NET_POLL_WAITING_MS = 500;
const NET_POLL_CONNECTED_MS = 2_000;
const BACKOFF_MAX_MS = 10_000;
const REFUSED_BACKOFF_MAX_MS = 60_000;

type AppFetch = (request: Request, env: unknown) => Response | Promise<Response>;

export type TunnelStatus = {
  state: HubTunnelState;
  transport: TunnelTransport | null;
  since: string | null;
  lastError: string | null;
  errorKind: HubNetFailureKind | null;
  attempt: number;
  nextRetryAt: string | null;
  lastDisconnect: { at: string; why: string } | null;
};

/** 本机此刻报给 Hub 的那份前端。没有构建身份（源码检出还没构建）时报一个占位：Hub 照样连，只是找不到这份前端。 */
export function reportedWebIdentity(): { version: string; webHash: string } {
  const build = currentWebBuild();
  return {
    version: build && isHubReportedVersion(build.version) ? build.version : "dev+unknown",
    webHash: build && isWebHash(build.webHash) ? build.webHash : "0".repeat(64),
  };
}

function describeDialError(error: unknown): string {
  if (error instanceof TunnelDialError && error.refused) return `Hub 拒绝了这台机器：${error.message}`;
  return describeHubNetError(error);
}

/**
 * HTTP/2 不许出现 HTTP/1 的逐跳头，带了 Node 当场抛错、这个响应整个发不出去。本机路由是照 HTTP/1 写的：
 * 事件流（Hono 的 streamSSE）就带着 `Transfer-Encoding: chunked`，不去掉的话经 Hub 的页面收不到任何推送。
 */
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade"];

function withoutHopByHop(response: Response): Response {
  if (!HOP_BY_HOP.some((name) => response.headers.has(name))) return response;
  const headers = new Headers(response.headers);
  for (const name of HOP_BY_HOP) headers.delete(name);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

class HubConnector {
  private fetch: AppFetch | null = null;
  private readonly server: Http2Server;
  /** 每条会话是哪个 Hub 账号。请求按它认人，不看请求头。 */
  private readonly accounts = new WeakMap<Http2Session, HubTunnelAccount>();
  /** 这一代循环的号：sync() 要停掉或换掉正在跑的那一圈就加一，旧的那一圈看到号变了自己收手。 */
  private generation = 0;
  /** `lifecycle`：这一圈跟的是哪一条绑定（state.ts 的绑定代号）。换了一条就重连，旧会话的回写也不再写进新绑定。 */
  private running: { generation: number; hubUrl: string; lifecycle: number } | null = null;
  private current: Http2Session | null = null;
  private wake: (() => void) | null = null;
  /** 中间层不放行 Upgrade 的 Hub：这个进程里对它一直用 WebSocket。 */
  private readonly preferWs = new Set<string>();
  private status: TunnelStatus = { state: "off", transport: null, since: null, lastError: null, errorKind: null, attempt: 0, nextRetryAt: null, lastDisconnect: null };
  /** 当前这条绑定上一次听 Hub 报的访问代号（shared/src/hub.ts `HubTunnelAccount.epoch`）。 */
  private epoch: { lifecycle: number; value: string | undefined } | null = null;
  /** 「Hub 上有没有你这份前端」：本机只采用当前会话上序号更大的那一条（shared/src/hub.ts HubWebStatus）。 */
  private web: { session: Http2Session; seq: number; status: HubWebStatus | null; lifecycle: number } | null = null;

  constructor() {
    const listener = getRequestListener((request, env) => {
      // 这个 server 只接隧道，进来的一定是 HTTP/2 请求。
      const session = (env.incoming as Http2ServerRequest).stream?.session;
      const account = session ? this.accounts.get(session) : undefined;
      if (!session || !account || !this.fetch) return Response.json({ error: "隧道已经收回" }, { status: 503 });
      bindHubPrincipal(request, { hubUserId: account.userId, hubName: account.name, session });
      return Promise.resolve(this.fetch(request, env)).then(withoutHopByHop);
    });
    // 声明支持扩展 CONNECT：预览的 WebSocket 走它，也是 Hub 认「这台本机支持经 Hub 预览」的标志（docs/hub.md 13.6）。
    this.server = http2.createServer({ settings: { enablePush: false, initialWindowSize: 4 * 1024 * 1024, enableConnectProtocol: true } }, listener);
    // CONNECT 不会进上面的 listener，单独一个事件；只有预览的 WebSocket 用它。
    this.server.on("connect", (request: Http2ServerRequest) => {
      const session = request.stream.session;
      const account = session ? this.accounts.get(session) : undefined;
      if (!session || !account) { request.stream.destroy(); return; }
      void previewConnectViaHub(request, { hubUserId: account.userId, hubName: account.name, session });
    });
  }

  /** 监听之后由 boot-work.ts 调一次。预览实例、没拿到单实例锁的实例不调：同一把机器身份只能有一条隧道。 */
  async start(fetch: AppFetch): Promise<void> {
    this.fetch = fetch;
    await this.sync();
  }

  /**
   * 绑定、开关、实例模式变了：该连就连上，不该连就当场断开。`revoke`：收紧了开关，照连但换一条新会话（写断开的原因）。
   */
  async sync(options: { revoke?: string } = {}): Promise<void> {
    const binding = await hubBinding();
    const lifecycle = hubLifecycle();
    const multi = await isMultiUser();
    const want = binding && binding.enabled && this.fetch && !multi ? binding.hubUrl : null;
    if (this.running && this.running.hubUrl === want && this.running.lifecycle === lifecycle && !options.revoke) return;
    // 收紧某一项开关只是换一条会话，绑定和「允许经 Hub 访问」都没动，预览凭证照用；其余几种停法都是收回。
    if (!options.revoke) revokeHubPreviews();
    this.stopLoop(options.revoke ?? (multi ? "实例转成了多人模式" : !binding ? "解绑了" : !binding.enabled ? "关掉了「允许经 Hub 访问」" : "换了一条绑定"));
    if (!want) {
      this.status = { ...this.status, state: "off", transport: null, since: null, attempt: 0, nextRetryAt: null };
      return;
    }
    const generation = ++this.generation;
    this.running = { generation, hubUrl: want, lifecycle };
    this.web = null;
    void this.loop(generation, want, lifecycle);
  }

  private stopLoop(why: string): void {
    if (!this.running) return;
    this.generation++;
    this.running = null;
    const session = this.current;
    this.current = null;
    if (session) {
      retireSession(session);
      session.destroy();
      console.log(`[navi] Hub 隧道：当场断开（${why}）`);
    }
    this.wake?.();
  }

  private live(generation: number): boolean {
    return this.generation === generation;
  }

  private async loop(generation: number, hubUrl: string, lifecycle: number): Promise<void> {
    let attempt = 0;
    let refused = false;
    while (this.live(generation)) {
      const transport: TunnelTransport = this.preferWs.has(hubUrl) ? "ws" : "upgrade";
      this.status = { ...this.status, state: "connecting", transport, attempt: attempt + 1, nextRetryAt: null };
      try {
        const why = await this.connectOnce(generation, hubUrl, transport, lifecycle);
        if (!this.live(generation)) return;
        this.status = { ...this.status, state: "connecting", since: null, lastDisconnect: { at: new Date().toISOString(), why } };
        console.log(`[navi] Hub 隧道断了（${why}），马上重连`);
        attempt = 0;
        refused = false;
      } catch (error) {
        if (!this.live(generation)) return;
        const dial = error instanceof TunnelDialError ? error : null;
        if (dial?.fallback && transport === "upgrade") {
          this.preferWs.add(hubUrl);
          console.log(`[navi] Hub 隧道：Upgrade 被中间层拦下（${dial.message.slice(0, 120)}），改走 WebSocket`);
          continue;
        }
        refused = dial?.refused ?? false;
        if (refused) revokeHubPreviews();
        const message = describeDialError(error);
        this.status = { ...this.status, state: refused ? "refused" : "error", since: null, lastError: message, errorKind: refused ? "network" : hubNetFailure(error) };
        if (attempt === 0) console.warn(`[navi] Hub 隧道连不上：${message}`);
        attempt++;
      }
      const cap = refused ? REFUSED_BACKOFF_MAX_MS : BACKOFF_MAX_MS;
      const base = attempt === 0 ? 250 : Math.min(cap, 500 * 2 ** (attempt - 1));
      const delay = base * (0.8 + Math.random() * 0.4);
      this.status = { ...this.status, nextRetryAt: new Date(Date.now() + delay).toISOString() };
      if (await this.backoff(delay, generation)) attempt = 0;
    }
  }

  /** 等着重拨。网卡地址一变就提前醒来（回 true），sync() 要停也会叫醒它。 */
  private backoff(ms: number, generation: number): Promise<boolean> {
    const before = networkSignature();
    return new Promise((resolve) => {
      const done = (changed: boolean) => {
        clearInterval(poll);
        clearTimeout(timer);
        if (this.wake === wake) this.wake = null;
        resolve(changed);
      };
      const wake = () => done(false);
      this.wake = wake;
      const timer = setTimeout(() => done(false), ms);
      const poll = setInterval(() => {
        if (!this.live(generation)) done(false);
        else if (networkSignature() !== before) done(true);
      }, NET_POLL_WAITING_MS);
    });
  }

  /** 连上一次，一直用到断。回断开的原因（给人看的）。 */
  private async connectOnce(generation: number, hubUrl: string, transport: TunnelTransport, lifecycle: number): Promise<string> {
    const { version, webHash } = reportedWebIdentity();
    const identity = localIdentity();
    const tunnel = await dialHubTunnel({ hubUrl, transport, publicKey: identity.publicKey, sign: signWithLocalKey, version, webHash });
    if (!this.live(generation)) {
      tunnel.socket.destroy();
      return "已停止";
    }
    const session = serveTunnel(this.server, tunnel);
    const binding = hubBindingCached();
    const account = tunnel.account ?? binding?.account;
    if (!account) {
      session.destroy();
      throw new Error("Hub 没告诉本机这条隧道绑的是哪个账号");
    }
    // 停用过又恢复了：停用之前签发的预览凭证不能活过来。要赶在这条会话接第一个请求之前。
    if (tunnel.account) {
      if (this.epoch?.lifecycle === lifecycle && this.epoch.value !== tunnel.account.epoch) revokeHubPreviews();
      this.epoch = { lifecycle, value: tunnel.account.epoch };
    }
    this.accounts.set(session, account);
    markSessionLive(session);
    this.current = session;
    this.web = { session, seq: 0, status: null, lifecycle };
    if (tunnel.account) void this.noteAccount(tunnel.account, lifecycle);
    this.status = { ...this.status, state: "connected", transport, since: new Date().toISOString(), lastError: null, errorKind: null, attempt: 0, nextRetryAt: null };
    console.log(`[navi] Hub 隧道连上了（${transport}，Hub 账号 ${account.name}）`);

    return new Promise<string>((resolve) => {
      let waiting = false;
      let ended = false;
      const ping = (timeoutMs: number, label: string) => {
        if (waiting || session.destroyed) return;
        waiting = true;
        const deadline = setTimeout(() => end(`${label} ${timeoutMs / 1000} 秒没回`), timeoutMs);
        try {
          session.ping((error) => {
            clearTimeout(deadline);
            waiting = false;
            if (error) end(`心跳出错：${error.message}`);
          });
        } catch (error) {
          clearTimeout(deadline);
          end(`心跳出错：${(error as Error).message}`);
        }
      };
      const pinger = setInterval(() => ping(PING_TIMEOUT_MS, "心跳"), PING_INTERVAL_MS);
      let lastTick = Date.now();
      const clock = setInterval(() => {
        const now = Date.now();
        if (now - lastTick > CLOCK_JUMP_MS) {
          // 刚睡醒：上一次心跳的定时器多半还挂着，别等它，立刻用短超时探一次。
          waiting = false;
          ping(PROBE_TIMEOUT_MS, "睡醒后探活");
        }
        lastTick = now;
      }, CLOCK_TICK_MS);
      let network = networkSignature();
      const nic = setInterval(() => {
        const next = networkSignature();
        if (next === network) return;
        network = next;
        waiting = false;
        ping(PROBE_TIMEOUT_MS, "换网后探活");
      }, NET_POLL_CONNECTED_MS);
      const end = (why: string) => {
        if (ended) return;
        ended = true;
        clearInterval(pinger);
        clearInterval(clock);
        clearInterval(nic);
        retireSession(session);
        if (this.current === session) this.current = null;
        session.destroy();
        resolve(why);
      };
      session.once("close", () => end("Hub 那头关掉了连接"));
      session.once("error", (error) => end(`连接出错：${error.message}`));
      session.once("goaway", () => end("Hub 不再接受这条连接（GOAWAY）"));
      if (!this.live(generation)) end("已停止");
    });
  }

  /**
   * Hub 告诉本机的账号信息（名字改了、成了管理员、管理员换了）记下来，设置页照它说。只写进这条会话连的那一条
   * 绑定：排着队的时候换了绑定，旧会话的账号就不该落到新绑定上。
   */
  private async noteAccount(account: HubTunnelAccount, lifecycle: number): Promise<void> {
    if (typeof account?.name !== "string" || !Array.isArray(account.admins)) return;
    await updateHubBinding((current) => current && JSON.stringify(current.account) !== JSON.stringify(account) ? { ...current, account } : UNCHANGED, { at: lifecycle })
      .catch((error) => console.warn(`[navi] 记 Hub 账号信息失败：${(error as Error).message}`));
  }

  /**
   * `POST /api/hub/status`：只采用**当前这条隧道会话**上、比已采用的更大的那一条，别的不改状态；回此刻在这条
   * 会话上采用的是第几号（不是当前会话就是 0）。
   */
  applyWebStatus(session: Http2Session, status: HubWebStatus): number {
    const web = this.web;
    if (!web || web.session !== session || session !== this.current) return 0;
    if (Number.isInteger(status.seq) && status.seq > web.seq && typeof status.webOnHub === "boolean" && isWebHash(status.webHash)) {
      web.seq = status.seq;
      web.status = status;
      if (status.account) void this.noteAccount(status.account, web.lifecycle);
    }
    return web.seq;
  }

  /** Hub 上有没有本机**此刻**这份前端。本机刚换了前端、Hub 还没核对过新的那份，答 null（不知道）。 */
  webOnHub(): boolean | null {
    const status = this.web?.status;
    if (!status || this.status.state !== "connected") return null;
    return status.webHash === reportedWebIdentity().webHash ? status.webOnHub : null;
  }

  tunnelStatus(): TunnelStatus {
    return { ...this.status };
  }

  health(binding: HubLocalBinding | null = hubBindingCached()): HubLocalHealth | null {
    if (!binding) return null;
    const { state, transport, since, lastError, errorKind } = this.status;
    return { url: binding.hubUrl, state, transport, since, lastError, errorKind, webOnHub: this.webOnHub() };
  }
}

export const hubConnector = new HubConnector();
