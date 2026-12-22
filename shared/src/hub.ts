// Hub 账号层的接口形状（docs/hub.md 6.1、10.5）：绑定码、绑定、本机交来的绑定请求。
//
// 浏览器 ↔ Hub 走 `/api/hub/*`，本机 ↔ Hub 走 `/_hub/*`（本机连接器那一侧由第 14 节第 6 条做）。
// 运行时函数只能走子路径 `@navi/shared/hub` 引用（理由同 multiuser.ts）。

/** `POST /api/hub/bind-code` 的应答：登录 Hub 的人拿去填进本机「设置 → Hub」的一次性码。 */
export interface HubBindCode {
  code: string;
  /** ISO 时间。10 分钟有效，用过一次即作废；同一个人再要一个，旧的作废。 */
  expiresAt: string;
}

/** 一条「Hub 账号 ↔ 本机」的绑定。第一期一个账号只绑一台本机，新绑的顶掉旧的（6.1）。 */
export interface HubBindingView {
  userId: string;
  userName: string;
  /** 本机机器身份（ed25519 公钥的 SPKI DER）的 sha256 hex，与接力用的是同一把（handoff-identity.ts）。 */
  fingerprint: string;
  /** 给人看的短指纹，同 `shortFingerprint`。 */
  shortFingerprint: string;
  /** 本机自报的机器名，只给人认，不参与任何判定。 */
  machineName: string;
  boundAt: string;
  /** 隧道最近一次握手或心跳的时间；从没连上过是 null。由隧道那一层写（第 14 节第 5 条）。 */
  lastSeenAt: string | null;
  /** 最近一次握手时本机报的版本，同上。 */
  lastVersion: string | null;
}

/**
 * 本机交给 `POST /_hub/bind` 的东西。`signature` 是本机私钥对 `hubBindCanonical(...)` 的 ed25519 签名
 * （base64）：码证明「登录 Hub 的那个人同意绑」，签名证明「交上来的这台机器持有这把私钥」。
 */
export interface HubBindRequest {
  code: string;
  /** ed25519 公钥，SPKI DER 的 base64。 */
  publicKey: string;
  /** 毫秒时间戳。Hub 只收前后 2 分钟以内的。 */
  ts: number;
  nonce: string;
  signature: string;
  machineName?: string;
}

/** `POST /_hub/bind` 的应答。 */
export interface HubBindResult {
  user: { id: string; name: string };
  fingerprint: string;
}

/**
 * 绑定签名覆盖的内容。带上 Hub 的主机名，这份签名就拿不到别的 Hub 去用；码只能用一次，同一台 Hub
 * 上重放也没用。改了格式就把版本号一起改掉。
 */
export function hubBindCanonical(input: { hubHost: string; ts: number; nonce: string; code: string }): string {
  return ["navi-hub-bind-v1", input.hubHost, String(input.ts), input.nonce, input.code].join("\n");
}

// ── 隧道（docs/hub.md 4.1）────────────────────────────────────────────────────
// 本机拨出、Hub 接住，之后这条连接上 Hub 是 HTTP/2 客户端、本机是 HTTP/2 服务端。

/** 本机拨号的两条路：首选 Upgrade，被中间层吃掉时退到 WebSocket。 */
export const HUB_TUNNEL_PATH = "/_hub/tunnel";
export const HUB_TUNNEL_WS_PATH = "/_hub/tunnel-ws";
/** Upgrade 通道的协议名（`Upgrade:` 头的值）。 */
export const HUB_TUNNEL_PROTOCOL = "navi-tunnel/1";

/** 握手请求头。版本号和指纹会进提示页和产物查找，Hub 先卡形状再用。 */
export const HUB_TUNNEL_HEADERS = {
  /** 本机 ed25519 公钥，SPKI DER 的 base64（同 `HubBindRequest.publicKey`）。 */
  machine: "x-navi-machine",
  ts: "x-navi-ts",
  nonce: "x-navi-nonce",
  signature: "x-navi-sig",
  version: "x-navi-version",
  webHash: "x-navi-web-hash",
  /** 101 应答头：这条隧道绑的是谁（`HubTunnelAccount` 的 JSON，base64url）。 */
  account: "x-navi-hub-account",
} as const;

/** 版本号的形状：正式版 `x.y.z`、源码构建 `dev+<短提交号>` 都在里面。 */
export const isHubReportedVersion = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9A-Za-z.+-]{1,64}$/.test(value);

/** 官方发布的版本号。只有这种 Hub 才去发布地址下载（5.3）。 */
export const isOfficialVersion = (value: string): boolean => /^\d+\.\d+\.\d+$/.test(value);

/**
 * 握手签名覆盖的内容。主机名是 **Hub 自己配置的公网主机名**（`hubPublicUrl` 的 host），不是请求的
 * `Host`：后者由前面的反代决定、不可信，用它的话这份签名能拿到别的 Hub 去重放。
 */
export function hubTunnelCanonical(input: { hubHost: string; ts: number | string; nonce: string; version: string; webHash: string }): string {
  return ["navi-hub-tunnel-v1", input.hubHost, String(input.ts), input.nonce, input.version, input.webHash].join("\n");
}

/** 握手应答里 Hub 告诉本机的：绑的是哪个账号、是不是管理员、管理员是谁（5.5「非管理员看到什么」）。 */
export interface HubTunnelAccount {
  userId: string;
  name: string;
  admin: boolean;
  /** 能登录的管理员的名字，给「请管理员（名字）导入」那句话用。 */
  admins: string[];
}

/** 隧道上 Hub 发给本机的请求带的头：这一条是哪个 Hub 账号发的。本机也只该信「这条隧道绑的是谁」。 */
export const HUB_FORWARD_HEADERS = {
  userId: "x-navi-hub-user",
  /** encodeURIComponent 过的名字（HTTP 头里放不了任意 Unicode）。 */
  userName: "x-navi-hub-name",
} as const;

/** 本机路由 `GET /api/hub/identity`（只认 Hub 来源）：Hub 每次心跳顺带问一次本机此刻的那份前端（5.5）。 */
export interface HubLocalIdentity {
  version: string;
  webHash: string;
}

/**
 * 本机路由 `POST /api/hub/status`（只认 Hub 来源）：Hub 告诉本机「Hub 上有没有你这份前端」（5.5）。
 *
 * 几条通知可能同时在路上，本机处理完成的先后不一定是 Hub 发出的先后；Hub 那头超时放弃的一条，本机也可能
 * 照样处理完。所以顺序由**本机这一头**守：`seq` 是这条隧道会话里 Hub 发出的先后（从 1 起、只增），本机只
 * 采用**当前这条隧道会话**上、比自己已采用的更大的那一条，别的（旧会话上迟到的、序号更小的）一律不改状态。
 * 不管采没采用，都回 `HubWebStatusAck`：报自己此刻采用的是这条会话上的第几号。Hub 只按这个号认定本机的
 * 状态，不按「哪一次请求回了 2xx」。
 */
export interface HubWebStatus {
  seq: number;
  webOnHub: boolean;
  version: string;
  webHash: string;
  account: HubTunnelAccount;
}

/** `POST /api/hub/status` 的应答：本机此刻在这条隧道会话上采用的是第几号通知（一条都还没采用是 0）。 */
export interface HubWebStatusAck {
  appliedSeq: number;
}

/** `GET /api/auth/state` 在 Hub 上给登录用户多带的一段：他的本机在不在线（hub-routes.md）。 */
export interface HubPresence {
  /** 这个账号绑没绑本机。没绑时下面几项都是 null / false。 */
  bound: boolean;
  online: boolean;
  /** 在线时是隧道握手 / 心跳报的，不在线时是最后一次在线时报的。 */
  version: string | null;
  webHash: string | null;
  /** 最后一次握手或心跳的时间（ISO）。 */
  lastSeen: string | null;
  transport: "upgrade" | "ws" | null;
  /** 这条隧道连上的时间（ISO）。不在线是 null。 */
  since: string | null;
  /** Hub 的产物仓库里有没有本机此刻那份前端。不在线是 null。 */
  webOnHub: boolean | null;
  /** Hub 自己的版本，给「这台 Hub 比你的 Navi 旧」那句提示用（5.4）。 */
  hubVersion: string | null;
}

/** `/api/*` 转发时本机不在线：Hub 回 503 带这一段。页面据此在顶上说一句，连回来后自己消失（第 8 节）。 */
export interface HubOfflineBody {
  error: string;
  hubOffline: true;
  bound: boolean;
  lastSeen: { at: string; version: string | null } | null;
}

// ── 前端产物（docs/hub.md 5.2）─────────────────────────────────────────────────

/** 产物包里的几个固定成员：`manifest.json`（同 web/build-manifest.json 的形状）、`manifest.sig`、`files/…`。 */
export const WEB_BUNDLE_MANIFEST = "manifest.json";
export const WEB_BUNDLE_SIGNATURE = "manifest.sig";
export const WEB_BUNDLE_FILES_DIR = "files";

/** 发布签名覆盖的内容：manifest.json 的原始字节前面加一行用途。改格式就把版本号一起改掉。 */
export const webManifestCanonical = (manifestJson: string): string => `navi-web-manifest-v1\n${manifestJson}`;

/** 一份产物是怎么进的仓库。 */
export type HubWebSource = "download" | "cli" | "upload" | "bundled";

/** 一条来源记录。同一份内容可以有好几条（先当开发版导入、后来验签确认是官方某一版），只增不减。 */
export interface HubWebClaim {
  version: string;
  /** 验过发布签名。 */
  signed: boolean;
  source: HubWebSource;
  /** 谁导入的：上传是账号名，命令行是系统用户名，下载和随 Hub 安装的是空串。 */
  by: string;
  importedAt: string;
}

/** `GET /api/hub/web-builds`、`navi hub list-web` 的一行。 */
export interface HubWebBuildView {
  webHash: string;
  /** 有官方来源就是官方版本号，否则是第一次导入时包里写的。 */
  version: string;
  signed: boolean;
  files: number;
  bytes: number;
  importedAt: string;
  /** 最近一次被浏览器请求（页面或资源）的时间；从没被请求过是 null。 */
  lastUsedAt: string | null;
  claims: HubWebClaim[];
}

/** `POST /api/hub/web-builds` 的应答。 */
export interface HubWebImportResult {
  build: HubWebBuildView;
  /** 仓库里本来就有这份内容，这次只是追加了来源记录。 */
  already: boolean;
}

/** `GET/PATCH /api/hub/settings`（只有管理员）。 */
export interface HubSettingsView {
  publicUrl: string;
  /** `""` = 用缺省地址。 */
  webDownloadBase: string;
  defaultWebDownloadBase: string;
}
