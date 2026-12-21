// Hub 的前端产物仓库:按「本机报来的版本」挑页面代码,页面代码只从这里出,绝不从本机取。
//
// 一份产物 = 一个 web/dist 目录 + manifest.json(版本、逐文件 sha256、整体 webHash)+ 发布签名。
// 仓库按 webHash 存目录:同一个版本号底下若内容不同(本机改过、自己构建的开发版),hash 对不上
// 就当没有这一版 —— 版本号只是给人看的标签和下载地址,真正的对齐判据是内容 hash。
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep, extname, resolve } from "node:path";
import { verifyWith, webManifestCanonical } from "./identity.mjs";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

export const OFFICIAL_VERSION = /^\d+\.\d+\.\d+$/;

export function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function walk(dir, base = dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, base, out);
    else out.push(relative(base, p).split(sep).join("/"));
  }
  return out.sort();
}

/** 整体 hash 只由「路径 + 文件 hash」决定,与打包时间、tar 元数据无关,本机能独立算出同一个值。 */
export function webHashOf(files) {
  const h = createHash("sha256");
  for (const path of Object.keys(files).sort()) h.update(`${path}\0${files[path]}\n`);
  return h.digest("hex");
}

export function manifestForDir(dir, version) {
  const files = {};
  for (const rel of walk(dir)) files[rel] = sha256File(join(dir, rel));
  return { version, webHash: webHashOf(files), files };
}

const safeRel = (p) => typeof p === "string" && p.length > 0 && !p.startsWith("/") && !p.split("/").some((s) => s === ".." || s === "" || s === ".");

export class WebStore {
  constructor({ dir, releasePublicKey, fetchBase }) {
    this.dir = dir;
    this.releasePublicKey = releasePublicKey || null;
    this.fetchBase = fetchBase || null;
    this.inflight = new Map();
    this.failed = new Map();
    mkdirSync(join(dir, "builds"), { recursive: true });
    this.reindex();
  }

  reindex() {
    this.scannedMtime = statSync(join(this.dir, "builds")).mtimeMs;
    this.builds = new Map(); // webHash → meta
    this.assets = new Map(); // assets/<file> → { owner: webHash, shas: Set<内容 sha256> }
    for (const hash of readdirSync(join(this.dir, "builds"))) {
      // meta.json 是「这一份已完整发布」的标记;没有它的目录是老的半成品,不认。
      const metaFile = join(this.dir, "builds", hash, "meta.json");
      if (!existsSync(metaFile)) continue;
      const meta = JSON.parse(readFileSync(metaFile, "utf8"));
      this.builds.set(hash, meta);
      for (const [rel, sha] of Object.entries(meta.files)) {
        if (!rel.startsWith("assets/")) continue;
        const a = this.assets.get(rel) ?? { owner: hash, shas: new Set() };
        a.shas.add(sha);
        this.assets.set(rel, a);
      }
    }
  }

  /**
   * 同一个资源路径在仓库里只有一种内容吗。vite 的 chunk 文件名带内容 hash,正常总是;但管理员
   * 导入的自编译产物可能有 `assets/main.js` 这种不带 hash 的名字、各版本内容不同 —— 那种路径
   * 不能永久缓存,也不能跨版本兜底,否则浏览器会拿着旧内容跑新页面。
   */
  assetUnambiguous(rel) {
    return (this.assets.get(rel)?.shas.size ?? 0) === 1;
  }

  /** 已在仓库里的这个版本号的官方(带签名)产物。 */
  officialBuildOf(version) {
    return [...this.builds.values()].find((b) => b.signed && b.version === version) ?? null;
  }

  list() {
    return [...this.builds.values()].map(({ version, webHash, signed, importedAt }) => ({ version, webHash, signed, importedAt }));
  }

  /** 本机报 { version, webHash }。只认 hash;版本号相同而 hash 不同 = 不是那份官方产物。 */
  resolve({ webHash }) {
    if (!webHash) return null;
    // 管理员在服务跑着时用命令导入的产物:builds 目录多了一项,它的 mtime 就变了,据此重扫。
    if (!this.builds.has(webHash) && statSync(join(this.dir, "builds")).mtimeMs !== this.scannedMtime) this.reindex();
    return this.builds.get(webHash) ?? null;
  }

  /**
   * 导入一个产物包(tar.gz)。签名验不过就拒收,除非管理员显式 allowUnsigned(自己构建的开发版)。
   * 逐文件核 hash、不许多文件少文件、不许路径越界,全部过了才原子地挪进仓库。
   */
  importBundle(file, { allowUnsigned = false } = {}) {
    const tmp = join(this.dir, `.import-${process.pid}-${Date.now()}`);
    mkdirSync(tmp, { recursive: true });
    try {
      // --no-same-owner / 不跟随绝对路径:tar 本身已拒绝 ../ 与绝对路径成员,下面逐文件再核一次。
      execFileSync("tar", ["-xzf", resolve(file), "-C", tmp, "--no-same-owner"], { stdio: "pipe" });
      const manifestJson = readFileSync(join(tmp, "manifest.json"), "utf8");
      const manifest = JSON.parse(manifestJson);
      const sigFile = join(tmp, "manifest.sig");
      let signed = false;
      if (existsSync(sigFile)) {
        if (!this.releasePublicKey) throw new Error("Hub 没有配置发布公钥,验不了签名");
        if (!verifyWith(this.releasePublicKey, webManifestCanonical(manifestJson), readFileSync(sigFile, "utf8").trim())) {
          throw new Error("发布签名验不过:这个包不是官方发布的,或者被改过");
        }
        signed = true;
      } else if (!allowUnsigned) {
        throw new Error("这个包没有发布签名。自己构建的开发版要加 --allow-unsigned 显式导入");
      }
      if (typeof manifest.version !== "string" || !manifest.files || typeof manifest.files !== "object") {
        throw new Error("manifest.json 形状不对");
      }
      const filesDir = join(tmp, "files");
      const actual = existsSync(filesDir) ? walk(filesDir) : [];
      const declared = Object.keys(manifest.files).sort();
      if (!declared.every(safeRel)) throw new Error("manifest 里有越界路径");
      if (actual.length !== declared.length || actual.some((p, i) => p !== declared[i])) {
        throw new Error("包里的文件与 manifest 列的不一致");
      }
      for (const rel of declared) {
        if (sha256File(join(filesDir, rel)) !== manifest.files[rel]) throw new Error(`文件内容与 manifest 不符:${rel}`);
      }
      const webHash = webHashOf(manifest.files);
      if (manifest.webHash !== webHash) throw new Error("manifest 的 webHash 与逐文件算出来的不一致");
      if (!manifest.files["index.html"]) throw new Error("包里没有 index.html");
      const target = join(this.dir, "builds", webHash);
      const already = () => {
        this.reindex();
        return { ...this.builds.get(webHash), already: true };
      };
      // 「已导入」只认完整性标记:目录在而 meta.json 不在 = 上次中途失败留下的半成品,清掉重来。
      if (existsSync(join(target, "meta.json"))) return already();
      rmSync(target, { recursive: true, force: true });
      // 整份在临时目录里备齐,最后一次 rename 发布:读的一方(另一个进程里的 Hub)要么看不见它,
      // 要么看见完整的一份;rename 同时改了 builds 目录的 mtime,读的一方据此重扫。
      const meta = { version: manifest.version, webHash, files: manifest.files, signed, importedAt: new Date().toISOString() };
      const stage = join(tmp, "publish");
      mkdirSync(stage);
      renameSync(filesDir, join(stage, "files"));
      writeFileSync(join(stage, "meta.json"), JSON.stringify(meta));
      try {
        renameSync(stage, target);
      } catch (e) {
        // 同一份被另一个导入抢先发布了:那就是成功。
        if (existsSync(join(target, "meta.json"))) return already();
        throw e;
      }
      this.reindex();
      return meta;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  /**
   * 官方版本缺产物时从发布地址拉(只拉形如 x.y.z 的版本,且必须带签名)。同一版本同时只拉一次;
   * 失败后一分钟内不重试,提示页如实说下载失败、给出离线导入的命令(国内服务器连 GitHub 不稳)。
   *
   * 完成的判据是**内容**,不是「这个版本号的包下载成功了」:官方这一版已经在仓库里、而本机要的
   * 指纹不是它,说明本机那份不是官方产物(自己构建却沿用了官方版本号),再下载多少次也一样 ——
   * 回 mismatch,由提示页让管理员导入那份自编译产物。
   * 返回 null = 这个版本不归它管(开发版 / 没配下载地址)。
   */
  ensureOfficial({ version, webHash }) {
    if (!this.fetchBase || !OFFICIAL_VERSION.test(version)) return null;
    const official = this.officialBuildOf(version);
    if (official) return official.webHash === webHash ? null : { state: "mismatch" };
    if (this.inflight.has(version)) return { state: "pending" };
    const failed = this.failed.get(version);
    if (failed && Date.now() - failed.at < 60_000) return { state: "failed", error: failed.error };
    const url = `${this.fetchBase}/v${version}/navi-web-${version}.tar.gz`;
    const job = (async () => {
      const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`下载 ${url} 失败:HTTP ${res.status}`);
      const tmpFile = join(this.dir, `.download-${version}-${Date.now()}.tar.gz`);
      writeFileSync(tmpFile, Buffer.from(await res.arrayBuffer()));
      try {
        const meta = this.importBundle(tmpFile, { allowUnsigned: false });
        // 发布地址上放错了包:不当成这一版,否则 officialBuildOf 永远找不到它、页面永远在「正在准备」。
        if (meta.version !== version) throw new Error(`发布地址上 ${version} 的包里写的是 ${meta.version}`);
        return meta;
      } finally {
        rmSync(tmpFile, { force: true });
      }
    })();
    this.inflight.set(version, job);
    job.then(
      () => this.failed.delete(version),
      (e) => this.failed.set(version, { error: e.message, at: Date.now() }),
    ).finally(() => this.inflight.delete(version));
    return { state: "pending" };
  }

  /** 发一个文件。index.html 不缓存;内容唯一的 assets 永久缓存,有歧义的每次核对。 */
  send(res, webHash, rel) {
    const meta = this.builds.get(webHash);
    if (!meta || !meta.files[rel]) return false;
    const file = join(this.dir, "builds", webHash, "files", rel);
    const immutable = rel.startsWith("assets/") && this.assetUnambiguous(rel);
    res.writeHead(200, {
      "content-type": MIME[extname(rel)] ?? "application/octet-stream",
      "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      etag: `"${meta.files[rel]}"`,
      "x-content-type-options": "nosniff",
      "x-navi-web-hash": webHash,
      "x-navi-web-version": meta.version,
    });
    createReadStream(file).pipe(res);
    return true;
  }

  /**
   * /assets/* 先在这个人当前那一版里找,找不到再按文件名在全部版本里找:本机升级后,
   * 还开着的旧页面懒加载旧 chunk 不至于 404。只在这个路径全仓库只有一种内容时才跨版本兜底,
   * 有歧义就不猜。
   */
  sendAsset(res, webHash, rel) {
    if (this.send(res, webHash, rel)) return true;
    const a = this.assets.get(rel);
    return a && this.assetUnambiguous(rel) ? this.send(res, a.owner, rel) : false;
  }
}
