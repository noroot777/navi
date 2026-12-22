#!/usr/bin/env node
// Hub 原型:账号登录、机器绑定、隧道、按版本发前端。只为验证 docs/hub.md 里「隧道」和「版本对齐」
// 两条,不接 server 主流程。正式实现时账号这一层直接复用 server/src/auth 的多人模式。
//
//   node hub.mjs serve                      起服务(HUB_HOST 默认 127.0.0.1,由 nginx 转进来)
//   node hub.mjs add-user <名字>            建账号并打印个人密钥(原型里代替邀请链接)
//   node hub.mjs import-web <包> [--allow-unsigned]
//   node hub.mjs list-web | bindings | unbind <指纹>
import http from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TunnelRegistry } from "./hub-tunnel.mjs";
import { OFFICIAL_VERSION, WebStore } from "./web-store.mjs";
import { bindCanonical, fingerprintOf, verifyWith } from "./identity.mjs";
import { esc, loginPage, messagePage } from "./hub-pages.mjs";

const env = process.env;
const DATA = env.HUB_DATA ?? "./hub-data";
const CONFIG = {
  host: env.HUB_HOST ?? "127.0.0.1",
  port: Number(env.HUB_PORT ?? 4317),
  publicHost: env.HUB_PUBLIC_HOST ?? "localhost",
  pingIntervalMs: Number(env.HUB_PING_INTERVAL_MS ?? 15_000),
  pingTimeoutMs: Number(env.HUB_PING_TIMEOUT_MS ?? 10_000),
};
mkdirSync(DATA, { recursive: true });

const log = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o }));
const sha = (s) => createHash("sha256").update(s).digest("hex");

// ── 状态:一个 JSON 文件,原子写 ──────────────────────────────────────────────
const STATE_FILE = join(DATA, "hub.json");
let state = { users: {}, sessions: {}, bindings: {}, seen: {} };
let loadedMtime = 0;
const bindCodes = new Map();
/**
 * 服务跑着时管理命令(add-user / unbind)也会写这份文件:按 mtime 重读。
 * 原型的边界:读改写之间没有跨进程锁,服务与管理命令**同一时刻**都在写时后写的会盖掉先写的
 * (丢一个刚建的账号或一次登录)。临时文件按进程分开,至少不会互相 rename 掉。正式实现是同一个
 * SQLite 库,写入由事务串行,没有这个问题。
 */
function fresh() {
  if (!existsSync(STATE_FILE)) return;
  const m = statSync(STATE_FILE).mtimeMs;
  if (m === loadedMtime) return;
  state = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  loadedMtime = m;
}
function save() {
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, STATE_FILE);
  loadedMtime = statSync(STATE_FILE).mtimeMs;
}
fresh();

const store = {
  bindingOf: (fp) => {
    fresh();
    const b = state.bindings[fp];
    return b && state.users[b.userId]?.status === "active" ? b : null;
  },
  noteSeen: (userId, info) => {
    fresh();
    state.seen[userId] = { at: new Date().toISOString(), version: info.version, webHash: info.webHash, online: info.online };
    save();
  },
};

const releasePublicKey = env.HUB_RELEASE_PUBKEY_FILE && existsSync(env.HUB_RELEASE_PUBKEY_FILE)
  ? readFileSync(env.HUB_RELEASE_PUBKEY_FILE, "utf8").trim()
  : null;
const web = new WebStore({ dir: join(DATA, "web"), releasePublicKey, fetchBase: env.HUB_WEB_BASE ?? null });

// ── CLI ───────────────────────────────────────────────────────────────────────
const [cmd, ...args] = process.argv.slice(2);
if (cmd === "add-user") {
  const name = args[0];
  if (!name) throw new Error("用法:add-user <名字>");
  const id = randomBytes(6).toString("hex");
  const key = `navik_${randomBytes(24).toString("base64url")}`;
  state.users[id] = { name, keyHash: sha(key), status: "active", createdAt: new Date().toISOString() };
  save();
  console.log(JSON.stringify({ id, name, key }));
  process.exit(0);
}
if (cmd === "import-web") {
  const meta = web.importBundle(args[0], { allowUnsigned: args.includes("--allow-unsigned") });
  console.log(JSON.stringify({ imported: meta.claim.version, webHash: meta.webHash, signed: meta.claim.signed, already: !!meta.already, claims: meta.claims.length }));
  process.exit(0);
}
if (cmd === "list-web") {
  console.log(JSON.stringify(web.list(), null, 2));
  process.exit(0);
}
if (cmd === "bindings") {
  console.log(JSON.stringify(Object.entries(state.bindings).map(([fp, b]) => ({ fp, user: state.users[b.userId]?.name, ...b })), null, 2));
  process.exit(0);
}
if (cmd === "unbind") {
  delete state.bindings[args[0]];
  save();
  console.log("unbound");
  process.exit(0);
}
if (cmd !== "serve") {
  console.error("用法见文件头");
  process.exit(2);
}

// ── HTTP ──────────────────────────────────────────────────────────────────────
const tunnels = new TunnelRegistry(store, { ...CONFIG, log });

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}
function html(res, status, body) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'",
  });
  res.end(body);
}
async function readJson(req, limit = 64 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error("body too large");
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}
function cookieOf(req, name) {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.cookie ?? "");
  return m?.[1] ?? null;
}
function userOf(req) {
  const token = cookieOf(req, "navi_hub");
  if (!token) return null;
  const userId = state.sessions[sha(token)];
  const user = userId ? state.users[userId] : null;
  return user && user.status === "active" ? { id: userId, ...user } : null;
}
/** 写操作的跨站判据,口径同 server/src/auth/middleware.ts 的 crossSiteRejection。 */
function crossSite(req) {
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return true;
  const origin = req.headers.origin;
  if (origin && new URL(origin).host !== req.headers.host) return true;
  return false;
}
const lastSeenText = (userId) => {
  const s = state.seen[userId];
  return s ? `上次在线是 ${new Date(s.at).toLocaleString("zh-CN", { hour12: false })}(版本 ${s.version || "未知"})` : "它还从没连上来过";
};

async function route(req, res) {
  const url = new URL(req.url, "http://hub");
  const path = url.pathname;
  fresh();

  // 隧道地址收到的不是升级请求:中间某一层把 Upgrade 头吃掉了。明确回 426,本机据此退到 WebSocket。
  if (path.startsWith("/_hub/tunnel")) return json(res, 426, { error: "这里只接受隧道升级请求" });

  if (path === "/_hub/healthz") return json(res, 200, { ok: true, tunnels: tunnels.count(), builds: web.list().length });

  if (path === "/_hub/login" && req.method === "POST") {
    if (crossSite(req)) return json(res, 403, { error: "跨站请求" });
    const { key } = await readJson(req);
    const hash = Buffer.from(sha(String(key ?? "")));
    const hit = Object.entries(state.users).find(([, u]) => timingSafeEqual(Buffer.from(u.keyHash), hash));
    if (!hit) return json(res, 401, { error: "密钥不对" });
    if (hit[1].status !== "active") return json(res, 403, { error: "账号已停用" });
    const token = randomBytes(32).toString("base64url");
    state.sessions[sha(token)] = hit[0];
    save();
    const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
    return json(res, 200, { ok: true }, { "set-cookie": `navi_hub=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}` });
  }

  // 本机拿一次性码来绑定:码证明「登录 Hub 的那个人同意」,签名证明「这台机器持有这把私钥」。
  if (path === "/_hub/bind" && req.method === "POST") {
    const { code, publicKey, ts, nonce, sig } = await readJson(req);
    const pending = bindCodes.get(String(code ?? ""));
    if (!pending || pending.expiresAt < Date.now()) return json(res, 400, { error: "绑定码不对或已过期" });
    if (Math.abs(Date.now() - Number(ts)) > 120_000) return json(res, 400, { error: "时间戳超出窗口" });
    if (!verifyWith(publicKey, bindCanonical({ hubHost: CONFIG.publicHost, ts, nonce, code }), sig)) {
      return json(res, 401, { error: "签名验不过" });
    }
    bindCodes.delete(code);
    const fp = fingerprintOf(publicKey);
    // 一个账号只绑一台本机:新绑的顶掉旧的(换电脑),旧的那台再连就被拒。
    for (const [k, b] of Object.entries(state.bindings)) if (b.userId === pending.userId) delete state.bindings[k];
    state.bindings[fp] = { userId: pending.userId, publicKey, boundAt: new Date().toISOString() };
    save();
    log({ ev: "bound", userId: pending.userId, fp: fp.slice(0, 16) });
    // 换绑:旧电脑还连着的那条、以及这台机器原先挂在别的账号下的那条,当场断开。
    tunnels.revalidate();
    return json(res, 200, { ok: true, user: state.users[pending.userId].name, fingerprint: fp });
  }

  const user = userOf(req);

  if (path === "/_hub/bind-code" && req.method === "POST") {
    if (!user) return json(res, 401, { error: "请先登录" });
    if (crossSite(req)) return json(res, 403, { error: "跨站请求" });
    const code = randomBytes(5).toString("hex").toUpperCase();
    bindCodes.set(code, { userId: user.id, expiresAt: Date.now() + 10 * 60_000 });
    return json(res, 200, { code, expiresInSec: 600 });
  }

  if (path === "/_hub/state") {
    if (!user) return json(res, 401, { error: "请先登录" });
    const t = tunnels.online(user.id);
    // 有人在看状态,就别让它对着一条半死的隧道说「在线」:有阵子没回话就立刻探一次。
    t?.suspect();
    return json(res, 200, {
      user: user.name,
      online: !!t,
      ...(t ? { version: t.version, webHash: t.webHash, transport: t.transport, since: t.connectedAt } : {}),
      lastSeen: state.seen[user.id] ?? null,
      web: t ? !!web.resolve(t) : null,
    });
  }

  if (path.startsWith("/api/")) {
    if (!user) return json(res, 401, { error: "请先登录 Hub" });
    if (req.method !== "GET" && req.method !== "HEAD" && crossSite(req)) return json(res, 403, { error: "跨站请求" });
    const t = tunnels.online(user.id);
    if (!t) return json(res, 503, { error: `你的 Navi 不在线,${lastSeenText(user.id)}`, hubOffline: true, lastSeen: state.seen[user.id] ?? null });
    return tunnels.forward(t, req, res, { "x-navi-hub-user": user.id });
  }

  if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "method not allowed" });

  // 下面都是页面代码:只从 Hub 自己的产物仓库出。
  const t = user ? tunnels.online(user.id) : null;
  t?.suspect();
  if (path.startsWith("/assets/")) {
    const rel = path.slice(1);
    if (web.sendAsset(req, res, t?.webHash ?? "", rel)) return;
    return json(res, 404, { error: "no such asset" });
  }
  if (!user) return html(res, 200, loginPage());
  if (!t) return html(res, 503, messagePage("你的 Navi 不在线", `${esc(lastSeenText(user.id))}。在自己电脑上打开 Navi,它会自动连回来。`, { refresh: 10 }));
  const build = web.resolve(t);
  if (build) return web.send(req, res, build.webHash, "index.html");
  return missingBuild(res, t);
}

/**
 * 本机报来的那份页面 Hub 手里没有。官方版本号去发布地址拉;拉到的内容和本机的指纹不一致
 * (自己构建却沿用了官方版本号),就和开发版一样只能等管理员导入,不再反复下载。
 */
function missingBuild(res, t) {
  const version = esc(t.version || "未知");
  const short = esc((t.webHash || "").slice(0, 12));
  const fetching = web.ensureOfficial(t);
  if (fetching?.state === "pending") {
    return html(res, 503, messagePage(`正在准备 ${version} 的页面`, "这台 Hub 第一次见到这个版本,正在从发布地址下载对应的页面,几秒后自动刷新。", { refresh: 3 }));
  }
  const custom = !OFFICIAL_VERSION.test(t.version) || fetching?.state === "mismatch";
  const why = fetching?.state === "failed"
    ? `从发布地址下载失败:${esc(fetching.error)}。`
    : fetching?.state === "mismatch" ? `它和官方 ${version} 版的页面内容不一样(多半是自己构建、沿用了官方版本号)。` : "";
  return html(res, 503, messagePage(
    custom ? "你的 Navi 是自己构建的版本" : `这台 Hub 还没有 ${version} 的页面`,
    `本机版本 ${version}(页面指纹 ${short})。${why}Hub 只发它自己保存的页面代码,不从你的电脑取。` +
      `请管理员把这台电脑上那份前端产物打包后导入:<code>navi hub import-web navi-web-${version}.tar.gz${custom ? " --allow-unsigned" : ""}</code>`,
  ));
}

const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    log({ ev: "route-error", path: req.url, error: e.message });
    if (!res.headersSent) json(res, 500, { error: e.message });
    else res.destroy();
  });
});
server.on("upgrade", (req, socket, head) => {
  if (!tunnels.handleUpgrade(req, socket, head)) socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
});
// SSE 长流和隧道都是长连接:关掉 node 自带的请求超时,存活交给心跳判。
server.requestTimeout = 0;
server.headersTimeout = 30_000;
server.keepAliveTimeout = 65_000;
server.listen(CONFIG.port, CONFIG.host, () => log({ ev: "listening", host: CONFIG.host, port: CONFIG.port, publicHost: CONFIG.publicHost }));
