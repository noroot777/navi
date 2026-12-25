// Hub 账号层的接口形状（docs/hub.md 6.1、10.5）：绑定码、绑定、本机交来的绑定请求。
//
// 浏览器 ↔ Hub 走 `/api/hub/*`，本机 ↔ Hub 走 `/_hub/*`（本机连接器那一侧由第 14 节第 6 条做）。
// 运行时函数只能走子路径 `@navi/shared/hub` 引用（理由同 multiuser.ts）。

/** `POST /api/hub/bind-code` 的应答：登录 Hub 的人拿去填进本机「设置 → Hub」的一次性码。 */
export interface HubBindCode {
  /** 这个码的号，拿它问「绑成了没有」（`GET /api/hub/bind-code/:id`）。旧 Hub 不给。 */
  id?: string;
  code: string;
  /** ISO 时间。10 分钟有效，用过一次即作废；同一个人再要一个，旧的作废。 */
  expiresAt: string;
}

/**
 * `GET /api/hub/bind-code/:id` 的应答，只有拿这个码的人问得到：`waiting` 还等着那边来绑；`bound` 就是这个码换来了
 * `machine` 这台；`void` 用不了了 —— 过期、又拿了一个新的，或者换来的那条绑定已经不在了。
 */
export type HubBindCodeState = { state: "waiting" } | { state: "void" } | { state: "bound"; machine: HubMachineView };

/** 一条「Hub 账号 ↔ 本机」的绑定。一个账号可以绑好几台，一台机器同一时刻只属于一个账号（6.1）。 */
export interface HubBindingView {
  userId: string;
  userName: string;
  /** 本机机器身份（ed25519 公钥的 SPKI DER）的 sha256 hex，与接力用的是同一把（handoff-identity.ts）。 */
  fingerprint: string;
  /** 给人看的短指纹，同 `shortFingerprint`。 */
  shortFingerprint: string;
  /** 给人看的名字：机主起的，没起就是本机自报的机器名（可能是空的）。只给人认，不参与任何判定。 */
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
  /**
   * 这一条绑定的号（Hub 拿它当这条绑定的主键），由本机出发前自己定。应答丢了、本机不知道 Hub 那边绑上没有时，
   * 本机照样知道「要撤回的是哪一条」，撤回只删这一条，不会误伤之后新绑的。不进签名：它只给这条绑定起名，
   * 被改了的后果是撤回对不上号、什么也不删。不给由 Hub 生成（命令行、旧客户端）。
   */
  bindingId?: string;
}

/** 绑定的号的形状。 */
export const HUB_BINDING_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

/** `POST /_hub/bind` 的应答。 */
export interface HubBindResult {
  user: { id: string; name: string };
  fingerprint: string;
  bindingId: string;
}

/**
 * 绑定签名覆盖的内容。带上 Hub 的主机名，这份签名就拿不到别的 Hub 去用；码只能用一次，同一台 Hub
 * 上重放也没用。改了格式就把版本号一起改掉。
 */
export function hubBindCanonical(input: { hubHost: string; ts: number; nonce: string; code: string }): string {
  return ["navi-hub-bind-v1", input.hubHost, String(input.ts), input.nonce, input.code].join("\n");
}

/**
 * `POST /_hub/bind/preview` 的应答：本机拿用户抄来的码先问一句「会绑到谁、管理员是谁」，绑定前那段告知
 * （6.6）要写出管理员的名字。码不作废，也不需要本机签名：它只回答拿着码的人本来就该知道的事。
 */
export interface HubBindPreview {
  /** Hub 自己配置的公网地址。本机只签用户填的那个地址的主机名，两者对不上就不往下走。 */
  publicUrl: string;
  account: { name: string };
  /** 能登录的管理员的名字。 */
  admins: string[];
}

/**
 * 本机交给 `POST /_hub/unbind`：本机设置里点「断开并解绑」，或者撤回一次没记下的绑定。签名证明是这台机器自己
 * 要解。只撤 `bindingId` 那一条：它已经不在（解过、这台机器又绑了一次）就什么也不删，迟到的撤回不会删掉之后新绑的那条。
 * 不论删没删到，Hub 都记下「这一号撤回了」，之后迟到的、带这一号的绑定请求一律被拒（答 409）：撤回和创建谁先到
 * Hub，结局都是这一号没有绑定。
 */
export interface HubUnbindRequest {
  publicKey: string;
  bindingId: string;
  ts: number;
  nonce: string;
  signature: string;
}

/** `POST /_hub/unbind` 的应答。`ok` 恒为 true（本机只认它）；`removed`：这一次有没有删掉一条。 */
export interface HubUnbindResult {
  ok: true;
  removed: boolean;
}

/** 解绑签名覆盖的内容。同绑定，带 Hub 的主机名；时间戳 Hub 只收前后 2 分钟。 */
export function hubUnbindCanonical(input: { hubHost: string; ts: number; nonce: string; fingerprint: string; bindingId: string }): string {
  return ["navi-hub-unbind-v2", input.hubHost, String(input.ts), input.nonce, input.fingerprint, input.bindingId].join("\n");
}

// ── 名下哪一台（docs/hub.md 6.7）──────────────────────────────────────────────
// 一个账号名下可以有好几台本机。页面和接口用网址参数 `machine=<编号>` 指明是哪一台；编号只在「登录的这个人名下」
// 里挑，不是凭证：指到别人的机器和指到不存在的机器，答复一模一样。

/** 网址参数名。Hub 转发前会把它剥掉，本机的业务路由看不到它。 */
export const HUB_MACHINE_PARAM = "machine";

/**
 * 一台机器的编号：机器指纹的前 8 位。本机自己也算得出（飞书卡片链接要带），解绑重绑不变；和短指纹的前两组、
 * 命令行认的「指纹前 8 位」是同一串。
 */
export const hubMachineId = (fingerprint: string): string => fingerprint.slice(0, 8).toLowerCase();

const isMachinePart = (part: string): boolean => part !== "" && new URLSearchParams(part).has(HUB_MACHINE_PARAM);

/**
 * 查询串里的编号。没带是 null；带了空的、或者带了两个不一样的是空串 —— 说不清是哪一台，按对不上处理，不挑一个用。
 */
export function readHubMachine(search: string): string | null {
  const values = new Set(new URLSearchParams(search).getAll(HUB_MACHINE_PARAM).map((value) => value.trim().toLowerCase()));
  if (values.size === 0) return null;
  return values.size === 1 ? [...values][0]! : "";
}

/** 去掉查询串里的编号。按原文切，不重新编码其余参数。回带 `?` 的串，什么都不剩时是空串。 */
export function stripHubMachine(search: string): string {
  const kept = search.replace(/^\?/, "").split("&").filter((part) => part !== "" && !isMachinePart(part));
  return kept.length ? `?${kept.join("&")}` : "";
}

/** 给一个地址（可带 `?…` 和 `#…`）补上编号；原来带着的换成这一个。`id` 为 null 时原样回。 */
export function withHubMachine(url: string, id: string | null): string {
  if (!id) return url;
  const hashAt = url.indexOf("#");
  const hash = hashAt < 0 ? "" : url.slice(hashAt);
  const bare = hashAt < 0 ? url : url.slice(0, hashAt);
  const queryAt = bare.indexOf("?");
  const rest = queryAt < 0 ? "" : stripHubMachine(bare.slice(queryAt));
  return `${queryAt < 0 ? bare : bare.slice(0, queryAt)}${rest ? `${rest}&` : "?"}${HUB_MACHINE_PARAM}=${encodeURIComponent(id)}${hash}`;
}

/**
 * Hub 发出一台机器的页面时盖上的 `<meta>`：这一页从头到尾属于哪一台。前端认它，不认地址栏 —— 页面里哪段代码改网址
 * 时漏了编号，请求也不会落到别的机器。本机直连的页面没有它。
 */
export const HUB_MACHINE_META = "navi-hub-machine";
/** 前端自己写在 index.html 里的 `<meta>`：这份前端的每个请求都会带编号。没有它的前端，名下有两台以上时不发。 */
export const HUB_MACHINE_AWARE_META = "navi-hub-machine-aware";

/**
 * Hub 发前端文件的地址：`/_hub/web/<webHash>/<文件>`。地址里写明是哪一份产物，页面和它一路加载的脚本、样式、字体
 * 都只从这一份里取（docs/hub.md 5.2）。
 */
export const HUB_WEB_FILES_PATH = "/_hub/web/";

/** `GET /api/hub/machines` 的一行：登录的这个人名下的一台本机，按绑定先后排。 */
export interface HubMachineView {
  /** 放进网址参数 `machine` 的编号。 */
  id: string;
  /** 给人看的名字：机主起的（`PATCH /api/hub/bindings/:fingerprint`），没起就是 `reportedName`。会重名，不能拿来当编号。 */
  name: string;
  /** 不起名时的叫法：本机自报的机器名，没报就是「没有名字的电脑」。旧 Hub 不给，它也改不了名。 */
  reportedName?: string;
  /** 完整指纹，改名和解绑接口（`PATCH`、`DELETE /api/hub/bindings/:fingerprint`）用它。 */
  fingerprint: string;
  shortFingerprint: string;
  online: boolean;
  /** 最近一次听到它回话的时间（ISO）；从没连上过是 null。 */
  lastSeenAt: string | null;
  /** 在线时是它此刻的版本，不在线时是最后一次在线时报的；从没连上过是 null。 */
  version: string | null;
  boundAt: string;
}

/** 起的名字最长多少个字。 */
export const HUB_MACHINE_NAME_MAX = 60;

/** `PATCH /api/hub/bindings/:fingerprint`：给自己名下的一台起名，空串 = 用回本机自报的机器名。应答是改后的 `HubMachineView`。 */
export interface HubMachineRename {
  name: string;
}

/** 一个请求落到名下哪一台：`ok` 挑出来了；`unspecified` 名下不止一台而没带编号；`unknown` 编号不在名下。 */
export type HubMachinePick = "ok" | "unbound" | "unspecified" | "unknown";

/** 挑不出是哪一台时，`/api/*` 一律回 409 带这一段，不转给任何一台。 */
export interface HubMachineErrorBody {
  error: string;
  hubMachine: "unspecified" | "unknown";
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
  /**
   * 这条绑定的访问代号：Hub 停用账号时换一个。本机发现它变了，就作废此前经 Hub 签发的预览凭证（docs/hub.md 13.7）——
   * 停用又恢复的那段时间本机可能一直离线，别处看不出停用过。老 Hub 不带。
   */
  epoch?: string;
}

/** 隧道上 Hub 发给本机的请求带的头：这一条是哪个 Hub 账号发的。本机也只该信「这条隧道绑的是谁」。 */
export const HUB_FORWARD_HEADERS = {
  userId: "x-navi-hub-user",
  /** encodeURIComponent 过的名字（HTTP 头里放不了任意 Unicode）。 */
  userName: "x-navi-hub-name",
  /** 预览域名的源（`https://preview.navi.example.com`）。只在打开预览和预览域名上的请求里带（docs/hub.md 第 13 节）。 */
  previewOrigin: "x-navi-hub-preview-origin",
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

/** `GET /api/auth/state` 在 Hub 上给登录用户多带的一段：请求指明的那台本机在不在线（hub-routes.md）。 */
export interface HubPresence {
  /** 这个账号绑没绑过本机。没绑、或者挑不出是哪一台时，下面几项都是 null / false。 */
  bound: boolean;
  /** 这次请求落到哪一台。不是 `ok` 时这一页的接口请求都会被拒，页面要先选一台。 */
  pick: HubMachinePick;
  /** 挑出来的那一台；`pick` 不是 `ok` 时是 null。 */
  machine: { id: string; name: string } | null;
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
  /** 这台 Hub 配没配预览域名。没配时页面不出现预览入口（第 13 节）；老 Hub 不带，按没配算。 */
  preview?: boolean;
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

/**
 * Linux 服务器版的包（`navi-<版本>-linux-<架构>.tar.gz`）发布签名覆盖的内容，签名放在同名的 `.sig` 里。文件名带着版本和
 * 架构，拿别的版本、别的架构的包来顶替也验不过。用的是前端产物那把发布钥匙，第一行的用途不同，两种签名不能互换。
 */
export const serverPackageCanonical = (name: string, sha256: string): string => `navi-linux-server-v1\n${name}\n${sha256}\n`;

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

/**
 * `GET /api/hub/program`（只有管理员）：Hub 程序自己是哪一版、能不能更新、正在更新到哪一步（docs/hub.md 10.6）。
 * `POST /api/hub/program/update` 开始更新到 `latest`，应答也是它。
 */
export interface HubProgramView {
  /** 正在跑的是哪一版；自己构建的是 `dev+…`，说不出是 null。 */
  version: string | null;
  /** 发布地址上最新的官方版本。null = 不知道：查了没查到（原因在 `checkError`），或者还没查过（`checkError` 也是 null）。 */
  latest: string | null;
  checkError: string | null;
  /** 这台装的方式不支持在网页上更新时，为什么；支持是 null。 */
  blocked: string | null;
  /** `latest` 比正在跑的新、这台也支持更新。`latest` 是 null 时的 false 不等于已是最新。 */
  canUpdate: boolean;
  /** 正在进行的那次更新。 */
  update: { version: string; phase: "downloading" | "installing" | "restarting"; received: number; total: number } | null;
  /** 最近一次没更新成的；之后更新成了就没有了。 */
  failure: { version: string; error: string; at: string } | null;
}

/** `GET/PATCH /api/hub/settings`（只有管理员）。 */
export interface HubSettingsView {
  publicUrl: string;
  /** `""` = 用缺省地址。 */
  webDownloadBase: string;
  defaultWebDownloadBase: string;
  /** 预览域名（只到 origin），`""` = 没配、不提供预览。 */
  previewUrl: string;
}

// ── 本机这一侧（docs/hub.md 4.2、5.5、6、8）────────────────────────────────────
// 本机设置 → Hub 读写的接口都在本机的 `/api/hub/*` 下，只认本机自己发的页面（经 Hub 来的一律不收，Hub 也
// 不转 `/api/hub/*`）。

/**
 * 绑定前本机设置页显示的那段话（6.6），用户确认过才能绑。写在这里是为了本机接口和设置页说的是同一句：
 * 如实告知，不包装成「安全」。
 */
export function hubBindNotice(input: { hubUrl: string; admins: string[] }): string {
  const admins = input.admins.length ? input.admins.join("、") : "（这台 Hub 还没有能登录的管理员）";
  return `绑定后，这台 Hub 的管理员（${input.hubUrl}，管理员：${admins}）在技术上能以你的身份操作这台电脑上的 Navi，`
    + "包括让 agent 在你的项目里改代码、跑命令，并能看到经过的所有内容。只绑定你信任的人运营的 Hub。";
}

/**
 * 隧道此刻的状态。`off`：没绑定，或者关掉了「允许经 Hub 访问」；`refused`：Hub 拒绝了握手（绑定已失效、时钟
 * 差太多），原因原文在 `lastError`；`error`：连不上（证书不受信、代理拒绝、网络不通），同样带原文。
 */
export type HubTunnelState = "off" | "connecting" | "connected" | "refused" | "error";

/**
 * 连 Hub 失败落在哪一类（第 9 节）：`cert` 证书不受信（含会解密 TLS 的公司代理换了证书）；`proxy` 坏在代理那一跳
 * （连不上代理、要认证、不放行、判不出该走哪个代理）；`network` 其余（拒绝连接、域名解析不出、超时、被 Hub 拒）。
 * 设置页的标题照它写，不笼统说「连不上」。
 */
export type HubNetFailureKind = "cert" | "proxy" | "network";

/** 本机能收紧的权限（6.4）。「允许经 Hub 访问」是 `HubConnectionView.enabled`，不在这里。 */
export interface HubLocalPermissions {
  /** 终端与常用命令。打开后经 Hub 能在本机执行任意命令，所以默认关。 */
  terminal: boolean;
  /** 浏览本机目录（加项目用）。 */
  fsBrowse: boolean;
  /** 修改执行器、供应商和 API key。关掉后经 Hub 只能用，不能改。 */
  executors: boolean;
  /** 验收、合并、推送。关掉后这些只能在本机上点。 */
  accept: boolean;
}

export const DEFAULT_HUB_LOCAL_PERMISSIONS: HubLocalPermissions = { terminal: false, fsBrowse: true, executors: true, accept: true };

/** `/api/health` 的 `instance.hub` 段（第 8 节），只对本机直连回答。没绑定时整段是 null。 */
export interface HubLocalHealth {
  url: string;
  state: HubTunnelState;
  transport: "upgrade" | "ws" | null;
  /** 这条隧道连上的时间（ISO）。没连上是 null。 */
  since: string | null;
  lastError: string | null;
  /** `lastError` 落在哪一类，没出错是 null。 */
  errorKind: HubNetFailureKind | null;
  /** Hub 上有没有本机此刻这份前端。Hub 还没说过、或者本机刚换了前端 Hub 还没核对是 null。 */
  webOnHub: boolean | null;
}

/** `GET /api/hub/connection`：本机设置 → Hub 那一页要的全部。 */
export interface HubConnectionView {
  bound: boolean;
  hubUrl: string | null;
  /** 绑的是 Hub 上哪个账号、是不是管理员、管理员是谁。握手和状态通知时 Hub 会更新它。 */
  account: HubTunnelAccount | null;
  boundAt: string | null;
  /** 本机的机器身份（绑没绑都有）：Hub 的绑定列表里认的就是它。 */
  fingerprint: string;
  shortFingerprint: string;
  /** 允许经 Hub 访问。关掉 = 断开隧道，不解绑。 */
  enabled: boolean;
  permissions: HubLocalPermissions;
  tunnel: {
    state: HubTunnelState;
    transport: "upgrade" | "ws" | null;
    since: string | null;
    lastError: string | null;
    errorKind: HubNetFailureKind | null;
    /** 正在连的是第几次（连上后归零）、下一次重试在什么时候（ISO）。 */
    attempt: number;
    nextRetryAt: string | null;
    lastDisconnect: { at: string; why: string } | null;
  };
  /** 本机此刻这份前端，和 Hub 上有没有它（5.5）。 */
  web: {
    version: string | null;
    webHash: string | null;
    webOnHub: boolean | null;
    /** 「导出界面」存成的文件名，和管理员要跑的那条导入命令。没有构建身份时是 null。 */
    exportName: string | null;
    importCommand: string | null;
  };
  /**
   * 飞书深链（第 7 节）。绑定后没填过的自动改成 Hub 的地址；用户自己填过别的，`pending` 为 true，设置页
   * 先问再改（`POST /api/hub/connection/feishu-link`）。没绑定时是 null。
   */
  feishuLink: { current: string | null; hub: string; pending: boolean } | null;
  /**
   * Hub 上可能还留着、本机要撤回的绑定（解绑时 Hub 没联系上、绑定的应答丢了、绑定作废了）。本机隔一阵自己重试，
   * 只撤那一条。`lastError` 是最近一次没撤成的原因。
   */
  cleanup: { pending: number; lastError: string | null };
}

/** `POST /api/hub/connection/preview` 的应答：绑定前给用户看的东西。 */
export interface HubBindPreviewView {
  hubUrl: string;
  preview: HubBindPreview;
  notice: string;
}

/** `DELETE /api/hub/connection` 的应答。Hub 没联系上时本机照样解绑、不再连它，Hub 上那条要去 Hub 上解。 */
export interface HubUnbindOutcome {
  view: HubConnectionView;
  hubUnbound: boolean;
  warning: string | null;
}

/** 本机留账（6.6）：经 Hub 来的写操作和被拒的请求各一条，`GET /api/hub/audit` 新的在前。 */
export interface HubAuditEntry {
  at: string;
  /** Hub 上的账号名，显示成「经 Hub · 账号名」。 */
  hubUser: string;
  method: string;
  path: string;
  status: number;
  /** 被本机的路由分类或权限开关拒掉时的原因；放行的是 null。 */
  denied: string | null;
}
