// Hub 侧的隧道（docs/hub.md 4.1、4.2）：接住本机拨进来的长连接，在上面以 **HTTP/2 客户端**身份向本机
// 发请求。方向是反的 —— 连接是本机主动拨出的（本机不开监听端口、不碰路由器和防火墙），请求却是 Hub
// 发给本机的。所以连接建好以后，Hub 用 http2.connect 的 createConnection 把这条 socket 当成「到本机的
// 连接」，本机那头用 http2 server 的 emit('connection') 接住。一条连接上多路复用：普通请求、SSE 长流、
// 大文件上传互不阻塞。
//
// 这一层守着一条不变量：**一条活着的隧道能用，当且仅当它那台机器的指纹此刻仍绑在这个账号上、账号仍
// 启用。** 只在握手时查一次不够 —— 解绑、换绑（同一台机器重新绑定，或者改绑到别的账号）、停用账号都发生在
// 连接建立之后。所以每次取用都复核（online），每 2 秒整体复核一次（管理命令在另一个进程里解绑时，没人
// 访问也及时断开），同进程的撤销另有即时通知（bindings.ts onBindingsRevoked）。不靠每条撤销路径记得
// 顺手关连接。
//
// 按**机器**存（byMachine，键是指纹）：一个账号名下几台可以同时连着，谁重连、谁掉线、解绑谁，都不碰另外几台。
//
// 复核和撤销管的是**所有还没关掉的会话**（live），不只是还接新请求的那一条（byMachine）：本机发了 GOAWAY
// 之后会话不再接新流，已经开着的 SSE 却照样在传，注册表「没了」不等于连接关了。
import http2, { type ClientHttp2Session } from "node:http2";
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  HUB_TUNNEL_HEADERS, HUB_TUNNEL_PATH, HUB_TUNNEL_PROTOCOL, HUB_TUNNEL_WS_PATH, hubMachineId, hubTunnelCanonical, isHubReportedVersion,
  type HubLocalIdentity, type HubPresence, type HubTunnelAccount, type HubWebStatus, type HubWebStatusAck,
} from "@navi/shared/hub";
import { isWebHash } from "@navi/shared/web-identity";
import { fingerprintOf, verifyWithPeerKey } from "../handoff-identity.js";
import { canSignIn, listUsers } from "../auth/store.js";
import { activeBindingOf, noteBindingSeen, onBindingsRevoked } from "./bindings.js";
import { tunnelExchange, type TunnelTarget } from "./forward.js";
import { machineName, pickMachine } from "./machine-pick.js";
import { hubPreviewUrl } from "./settings.js";
import { acceptKeyFor, wsDuplex } from "./ws-frames.js";

/** 握手时间戳只收前后 2 分钟（同绑定）。 */
const HANDSHAKE_WINDOW_MS = 2 * 60_000;
const NONCE_TTL_MS = 5 * 60_000;
/** 心跳：两头各自每 15 秒 PING 一次，10 秒没回就判死（4.2）。 */
const PING_INTERVAL_MS = 15_000;
const PING_TIMEOUT_MS = 10_000;
/** 有人要用、而它已经这么久没回过话：立刻用短超时探一次。 */
const SUSPECT_AFTER_MS = 5_000;
const PROBE_TIMEOUT_MS = 3_000;
const REVALIDATE_MS = 2_000;
/** 状态通知的「号 → 内容」最多留这么多条（最近的）。查不到的号只当「知道号、不知道内容」，照样重发。 */
const STATUS_SENT_KEPT = 16;

export type TunnelEntry = TunnelTarget & {
  id: string;
  fingerprint: string;
  transport: "upgrade" | "ws";
  version: string;
  webHash: string;
  account: HubTunnelAccount;
  connectedAt: number;
  lastAck: number;
  /**
   * 「Hub 上有没有你这份前端」的通知进度（syncWebStatus）。`sent`：最近发出过的几条（号 → 内容）；`acked` /
   * `ackedSeq`：本机报来的、它采用的最新一条的号和内容（内容查不到时是 null）。
   */
  status: { seq: number; sent: Map<number, string>; inflight: Set<number>; acked: string | null; ackedSeq: number };
  /**
   * 这台本机支不支持经 Hub 预览：它在 HTTP/2 SETTINGS 里声明了扩展 CONNECT（hub-local/connector.ts），旧版本没有。
   * 连上后的第一个来回就有答案；连接先断了算不支持。
   */
  previewable: Promise<boolean>;
  /** 身份问答的先后（refreshIdentity）：发出时取号，只认比已采用的更新的应答。 */
  identity: { seq: number; applied: number };
};

export type TunnelRegistryOptions = {
  /** Hub 自己配置的公网主机名（`hubPublicUrl` 的 host），握手签名里认的就是它。 */
  publicHost: string;
  /** 产物仓库里有没有这一份前端（web-store.ts）。 */
  hasWeb(webHash: string): boolean;
  hubVersion: string | null;
};

type Handshake =
  | { ok: true; userId: string; userName: string; fingerprint: string; version: string; webHash: string; epoch: string }
  | { ok: false; status: 400 | 401; error: string };

const log = (message: string): void => console.log(`[navi] Hub 隧道：${message}`);
/** 日志里怎么叫一条隧道：账号名下可能有好几台，带上机器编号。 */
const label = (entry: { userName: string; fingerprint: string }): string => `${entry.userName}（机器 ${hubMachineId(entry.fingerprint)}）`;

export class TunnelRegistry {
  /** 每台机器（指纹）此刻接新请求的那一条。 */
  private readonly byMachine = new Map<string, TunnelEntry>();
  /** 全部还没关掉的会话，含被顶替、发过 GOAWAY 还有流在传的。撤销和复核管的是它。 */
  private readonly live = new Set<TunnelEntry>();
  private readonly nonces = new Map<string, number>();
  private revalidating = false;

  constructor(private readonly options: TunnelRegistryOptions) {
    onBindingsRevoked((fingerprints) => {
      for (const entry of [...this.live]) if (fingerprints.includes(entry.fingerprint)) this.revoke(entry, "解绑或停用");
    });
    setInterval(() => void this.revalidate(), REVALIDATE_MS).unref();
  }

  count(): number {
    return this.byMachine.size;
  }

  /** 这个人名下这台机器此刻能用的隧道。见文件头那条不变量。 */
  async online(userId: string, fingerprint: string): Promise<TunnelEntry | null> {
    const entry = this.peek(userId, fingerprint);
    if (!entry || !(await this.stillBound(entry))) return null;
    return this.byMachine.get(fingerprint) === entry ? entry : null;
  }

  /** 只看一眼连没连着（机器列表、选机器页、在线状态），不复核绑定，不拿它发请求。 */
  peek(userId: string, fingerprint: string): TunnelEntry | null {
    const entry = this.byMachine.get(fingerprint);
    return entry?.userId === userId ? entry : null;
  }

  /** 这条会话那台机器的指纹此刻还绑在这个账号上、账号还启用。不成立就当场断开。 */
  private async stillBound(entry: TunnelEntry): Promise<boolean> {
    const binding = await activeBindingOf(entry.fingerprint);
    if (binding?.userId === entry.userId) return true;
    this.revoke(entry, binding ? "这台机器换绑到了别的账号" : "绑定已解除或账号已停用");
    return false;
  }

  private async revalidate(): Promise<void> {
    if (this.revalidating) return;
    this.revalidating = true;
    try {
      for (const entry of [...this.live]) await this.stillBound(entry).catch(() => false);
    } finally {
      this.revalidating = false;
    }
  }

  private revoke(entry: TunnelEntry, why: string): void {
    if (this.byMachine.get(entry.fingerprint) === entry) {
      this.byMachine.delete(entry.fingerprint);
      log(`${label(entry)}的隧道当场断开（${why}）`);
    }
    entry.session.destroy();
  }

  /** `GET /api/auth/state` 的 hub 段。只读状态，不去探（探活留给真要用隧道的请求）。 */
  async presence(userId: string, machineId: string | null): Promise<HubPresence> {
    const pick = await pickMachine(userId, machineId);
    const hubVersion = this.options.hubVersion;
    const binding = pick.kind === "ok" ? pick.binding : null;
    const machine = binding ? { id: hubMachineId(binding.fingerprint), name: machineName(binding) } : null;
    const common = { bound: pick.machines.length > 0, pick: pick.kind, machine, hubVersion, preview: !!(await hubPreviewUrl()) };
    const entry = binding && this.peek(userId, binding.fingerprint);
    if (entry) {
      return {
        ...common, online: true, version: entry.version, webHash: entry.webHash, lastSeen: new Date(entry.lastAck).toISOString(),
        transport: entry.transport, since: new Date(entry.connectedAt).toISOString(), webOnHub: this.options.hasWeb(entry.webHash),
      };
    }
    return {
      ...common, online: false, version: binding?.lastVersion ?? null, webHash: binding?.lastWebHash ?? null,
      lastSeen: binding?.lastSeenAt ?? null, transport: null, since: null, webOnHub: null,
    };
  }

  /** `server.on('upgrade')` 的处理。路径不是隧道就返回 false，交给别人。 */
  handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): boolean {
    const path = new URL(req.url ?? "/", "http://hub").pathname;
    const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
    let transport: "upgrade" | "ws";
    if (path === HUB_TUNNEL_PATH && upgrade === HUB_TUNNEL_PROTOCOL) transport = "upgrade";
    else if (path === HUB_TUNNEL_WS_PATH && upgrade === "websocket" && req.headers["sec-websocket-key"]) transport = "ws";
    else return false;
    socket.on("error", () => socket.destroy());
    void this.verifyHandshake(req).then(async (checked) => {
      if (!checked.ok) {
        const body = Buffer.from(checked.error);
        const reason = checked.status === 401 ? "Unauthorized" : "Bad Request";
        socket.end(`HTTP/1.1 ${checked.status} ${reason}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
        log(`拒绝了一次握手（${transport}）：${checked.error}`);
        return;
      }
      const account = { ...await accountOf(checked.userId, checked.userName), ...(checked.epoch ? { epoch: checked.epoch } : {}) };
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 15_000);
      const accountHeader = `${HUB_TUNNEL_HEADERS.account}: ${Buffer.from(JSON.stringify(account)).toString("base64url")}\r\n`;
      let stream: Duplex;
      if (transport === "ws") {
        socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n" +
          `sec-websocket-accept: ${acceptKeyFor(String(req.headers["sec-websocket-key"]))}\r\n${accountHeader}\r\n`);
        stream = wsDuplex(socket, { mask: false, head });
      } else {
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: ${HUB_TUNNEL_PROTOCOL}\r\nconnection: Upgrade\r\n${accountHeader}\r\n`);
        if (head?.length) socket.unshift(head);
        // 坑 2：http.Server 交出来的升级 socket 是 allowHalfOpen 的，对端 FIN 之后它不会自己关，HTTP/2 会话
        // 也就一直以为连着，要等心跳超时才发现。对端说完了就是断了，当场收掉。
        socket.on("end", () => socket.destroy());
        stream = socket;
      }
      this.attach({ ...checked, transport, account }, stream);
    }).catch((error) => {
      log(`握手处理出错：${(error as Error).message}`);
      socket.destroy();
    });
    return true;
  }

  private async verifyHandshake(req: IncomingMessage): Promise<Handshake> {
    const header = (name: string): string => String(req.headers[name] ?? "");
    const publicKey = header(HUB_TUNNEL_HEADERS.machine);
    const ts = header(HUB_TUNNEL_HEADERS.ts);
    const nonce = header(HUB_TUNNEL_HEADERS.nonce);
    const signature = header(HUB_TUNNEL_HEADERS.signature);
    const version = header(HUB_TUNNEL_HEADERS.version);
    const webHash = header(HUB_TUNNEL_HEADERS.webHash);
    if (!publicKey || !ts || !nonce || !signature) return { ok: false, status: 401, error: "握手缺少机器身份（公钥、时间戳、一次性数、签名）" };
    // 版本号和指纹是本机给的数据，要进提示页和产物查找：先卡形状，再谈别的。
    if (!isHubReportedVersion(version) || !isWebHash(webHash) || !/^[0-9a-f]{16,64}$/i.test(nonce)) {
      return { ok: false, status: 400, error: "握手里的版本号、前端指纹或一次性数形状不对" };
    }
    const fingerprint = fingerprintOf(publicKey);
    const binding = await activeBindingOf(fingerprint);
    if (!binding || binding.publicKey !== publicKey) return { ok: false, status: 401, error: "这台机器没有绑定到任何启用中的账号（解绑了，或者账号被停用了）" };
    if (Math.abs(Date.now() - Number(ts)) > HANDSHAKE_WINDOW_MS) return { ok: false, status: 401, error: "时间戳超出窗口：两台机器的时钟差太多了" };
    const now = Date.now();
    for (const [seen, expires] of this.nonces) if (expires < now) this.nonces.delete(seen);
    if (this.nonces.has(nonce)) return { ok: false, status: 401, error: "重放的握手" };
    const canonical = hubTunnelCanonical({ hubHost: this.options.publicHost, ts, nonce, version, webHash });
    if (!verifyWithPeerKey(publicKey, canonical, signature)) return { ok: false, status: 401, error: "签名验不过（签的 Hub 地址对不上，或者不是这把私钥签的）" };
    this.nonces.set(nonce, now + NONCE_TTL_MS);
    return { ok: true, userId: binding.userId, userName: binding.userName, fingerprint, version, webHash, epoch: binding.accessEpoch };
  }

  private attach(info: Extract<Handshake, { ok: true }> & { transport: "upgrade" | "ws"; account: HubTunnelAccount }, stream: Duplex): void {
    const session: ClientHttp2Session = http2.connect("http://navi-local.invalid", {
      createConnection: () => stream,
      settings: { enablePush: false, initialWindowSize: 4 * 1024 * 1024 },
    });
    session.on("connect", () => session.setLocalWindowSize(16 * 1024 * 1024));
    let waiting = false;
    const entry: TunnelEntry = {
      id: randomBytes(4).toString("hex"),
      userId: info.userId,
      userName: info.userName,
      fingerprint: info.fingerprint,
      transport: info.transport,
      version: info.version,
      webHash: info.webHash,
      account: info.account,
      session,
      connectedAt: Date.now(),
      lastAck: Date.now(),
      status: { seq: 0, sent: new Map(), inflight: new Set(), acked: null, ackedSeq: 0 },
      identity: { seq: 0, applied: 0 },
      previewable: new Promise((resolve) => {
        session.once("remoteSettings", (settings) => resolve(settings.enableConnectProtocol === true));
        session.once("close", () => resolve(false));
      }),
      // 有人要用这条隧道、而它已经有一阵没回过话：立刻用短超时探一次。本机睡着或换了网时，浏览器那头
      // 不至于对着一条半死的连接干等一整轮心跳（最长 25 秒）才看到「不在线」。
      suspect: () => { if (Date.now() - entry.lastAck > SUSPECT_AFTER_MS) ping(PROBE_TIMEOUT_MS); },
      alive: () => { entry.lastAck = Date.now(); },
    };
    const ping = (timeoutMs: number, then?: () => void): void => {
      if (waiting || session.destroyed) return;
      waiting = true;
      const deadline = setTimeout(() => {
        log(`${label(entry)}的隧道 ${timeoutMs}ms 没回 PING，判断已断`);
        session.destroy();
      }, timeoutMs);
      try {
        session.ping((error) => {
          clearTimeout(deadline);
          waiting = false;
          if (error) { session.destroy(); return; }
          entry.lastAck = Date.now();
          then?.();
        });
      } catch {
        clearTimeout(deadline);
        session.destroy();
      }
    };
    const old = this.byMachine.get(entry.fingerprint);
    this.byMachine.set(entry.fingerprint, entry);
    this.live.add(entry);
    // 同一台机器新连上来就顶掉它自己的旧连接：旧的多半是网络切换后半死的那条，留着只会吞请求。
    if (old) old.session.destroy();
    log(`${label(entry)}连上了（${entry.transport}，版本 ${entry.version}）`);
    const seen = (at?: number) => noteBindingSeen(entry.fingerprint, { version: entry.version, webHash: entry.webHash, at: at ? new Date(at).toISOString() : undefined })
      .catch((error) => log(`记上次在线失败：${(error as Error).message}`));
    void seen();
    session.once("connect", () => void this.syncWebStatus(entry));

    // 心跳顺带问一次本机此刻是哪份前端：源码检出里重新构建、不重启，握手时报的指纹就过时了（5.5）。上一次
    // 状态没通知成功的，也在这里重试。
    const timer = setInterval(() => ping(PING_TIMEOUT_MS, () => {
      void seen();
      if (this.byMachine.get(entry.fingerprint) === entry) void this.refreshIdentity(entry).then(() => this.syncWebStatus(entry));
    }), PING_INTERVAL_MS);
    // 不再接新请求：退出 byMachine。会话本身要等 close 才退出 live —— 心跳照跑、撤销照管，存量流断不了就靠它们。
    const retire = (why: string): void => {
      if (this.byMachine.get(entry.fingerprint) !== entry) return;
      this.byMachine.delete(entry.fingerprint);
      void seen(entry.lastAck);
      log(`${label(entry)}的隧道断了（${why}）`);
    };
    session.on("close", () => {
      clearInterval(timer);
      this.live.delete(entry);
      retire("close");
    });
    session.on("error", (error: NodeJS.ErrnoException) => retire(`error: ${error.code ?? error.message}`));
    session.on("goaway", () => retire("goaway：本机不再接新请求"));
    stream.on("error", () => session.destroy());
  }

  /**
   * 问本机此刻的 `{version, webHash}`。本机还没有这条路由（老版本）就沿用握手时报的。心跳和发页面会同时问，
   * 应答可能乱序到：发出时取号，比已经采用的旧就丢掉，免得重新构建期间一份迟到的旧身份把新的盖回去。
   */
  async refreshIdentity(entry: TunnelEntry): Promise<void> {
    const seq = ++entry.identity.seq;
    try {
      const reply = await tunnelExchange(entry, { method: "GET", path: "/api/hub/identity", timeoutMs: 5_000, maxBytes: 64 * 1024 });
      if (reply.status !== 200) return;
      const identity = JSON.parse(reply.body.toString("utf8")) as Partial<HubLocalIdentity>;
      if (!isHubReportedVersion(identity.version) || !isWebHash(identity.webHash) || seq < entry.identity.applied) return;
      entry.identity.applied = seq;
      entry.version = identity.version;
      entry.webHash = identity.webHash;
    } catch {
      return;
    }
  }

  /** 发页面前去借本机页面文档之前取的号（见 adoptPageHash）。 */
  identityTicket(entry: TunnelEntry): number {
    return ++entry.identity.seq;
  }

  /**
   * 发页面前取到的本机页面文档上盖着另一份指纹：本机刚换了前端。认它，再问一次身份把版本号补上。调用方要等
   * 这一步：拿新指纹配旧版本号去挑提示页会挑错（官方新版会被说成「自己构建、沿用了官方版本号」）。
   * `ticket` 是去借文档之前取的号：借的工夫里已经采用了更新的身份（心跳问到的），这份文档就是迟到的旧的，不认。
   */
  async adoptPageHash(entry: TunnelEntry, webHash: string, ticket: number): Promise<void> {
    if (!isWebHash(webHash) || webHash === entry.webHash || ticket < entry.identity.applied) return;
    entry.webHash = webHash;
    entry.identity.applied = ticket;
    await this.refreshIdentity(entry);
    await this.syncWebStatus(entry);
  }

  /**
   * 把「Hub 上有没有你这份前端」连同它说的是哪一份（版本、指纹）告诉本机（5.5），本机设置页那一行据此改字。
   * 换了一份前端、有没有却没变（两份 Hub 都有）也要说。
   *
   * 顺序由本机守（协议见 shared/src/hub.ts HubWebStatus）：每条带这条会话里的发出序号，本机只采用更大的，
   * 并在应答里报它此刻采用的是第几号。Hub 这一头据此只认一件事 —— **本机采用了第 `ackedSeq` 号**。这句话
   * 只在 Hub 之后没再发过更大的号时才等于「本机此刻停在那一条上」：发过而没等到下文（失败、超时、回执丢了）
   * 的那几条，本机可能已经采用了，Hub 说不准。所以只有「最后发出的就是本机报回已采用的那一号、内容也正是现在
   * 要说的」才不发；别的情况都用一个新号把现在的状态重申一遍，直到本机报回采用了它。
   */
  async syncWebStatus(entry: TunnelEntry): Promise<void> {
    const progress = entry.status;
    const webOnHub = this.options.hasWeb(entry.webHash);
    const key = JSON.stringify([webOnHub, entry.version, entry.webHash]);
    if (progress.ackedSeq === progress.seq && progress.acked === key) return;
    // 最后发出的那一条就是这个状态、还在路上：等它的下文，不重复发。
    if (progress.inflight.has(progress.seq) && progress.sent.get(progress.seq) === key) return;
    const seq = ++progress.seq;
    progress.sent.set(seq, key);
    // Map 按插入先后排，也就是按号排：挤掉最旧的。
    if (progress.sent.size > STATUS_SENT_KEPT) progress.sent.delete(progress.sent.keys().next().value!);
    progress.inflight.add(seq);
    const status: HubWebStatus = { seq, webOnHub, version: entry.version, webHash: entry.webHash, account: entry.account };
    try {
      const reply = await tunnelExchange(entry, {
        method: "POST", path: "/api/hub/status", headers: { "content-type": "application/json" }, body: JSON.stringify(status), timeoutMs: 5_000, maxBytes: 64 * 1024,
      });
      if (reply.status < 200 || reply.status >= 300) return;
      const { appliedSeq } = JSON.parse(reply.body.toString("utf8")) as Partial<HubWebStatusAck>;
      // 本机报的号只增不减，取见过的最大值；比 Hub 发过的还大是对端乱报，不认。
      if (!Number.isInteger(appliedSeq) || appliedSeq! <= progress.ackedSeq || appliedSeq! > progress.seq) return;
      progress.ackedSeq = appliedSeq!;
      progress.acked = progress.sent.get(appliedSeq!) ?? null;
      for (const old of progress.sent.keys()) if (old < appliedSeq!) progress.sent.delete(old);
    } catch {
      // 心跳时再比。
    } finally {
      progress.inflight.delete(seq);
    }
  }

  /** 产物仓库刚收进一份前端：报着这份指纹的本机都该知道了。 */
  syncAll(): void {
    for (const entry of this.byMachine.values()) void this.syncWebStatus(entry);
  }
}

/** 握手应答里给本机的账号信息。 */
async function accountOf(userId: string, userName: string): Promise<HubTunnelAccount> {
  const rows = await listUsers();
  const admins = rows.filter((row) => row.role === "admin" && canSignIn(row)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { userId, name: userName, admin: admins.some((row) => row.id === userId), admins: admins.map((row) => row.name) };
}
