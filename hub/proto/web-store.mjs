// Hub 的前端产物仓库:按「本机报来的版本」挑页面代码,页面代码只从这里出,绝不从本机取。
//
// 一份产物 = 一个 web/dist 目录 + manifest.json(版本、逐文件 sha256、整体 webHash)+ 发布签名。
// 仓库按 webHash 存目录:同一个版本号底下若内容不同(本机改过、自己构建的开发版),hash 对不上
// 就当没有这一版 —— 版本号只是给人看的标签和下载地址,真正的对齐判据是内容 hash。
//
// 仓库的不变量:**带 meta.json 的产物目录一经发布,不会被改写、挪走或删掉**。导入只做两种写:
//   · 把在临时目录里备齐的整份 rename 进 builds/ —— rename 不会顶掉非空目录,所以撞上别人刚发布的
//     完整产物只会失败,不会覆盖;
//   · 往已发布的产物里**追加**来源记录(claims/),每条一个文件,先写临时文件再 rename,只增不改。
// 没有任何「先看一眼、再删」的步骤,并发导入不会删掉别人刚发布成功的产物。
// (不带 meta.json 的残留目录也不删:它挡着的名字顺延,见 importBundle。)
import { createHash, randomBytes } from "node:crypto";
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

const uniq = () => `${process.pid}-${randomBytes(4).toString("hex")}`;
const BUSY = new Set(["ENOTEMPTY", "EEXIST", "EISDIR", "ENOTDIR", "EPERM"]);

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
    this.buildsDir = join(dir, "builds");
    this.releasePublicKey = releasePublicKey || null;
    this.fetchBase = fetchBase || null;
    this.inflight = new Map();
    this.failed = new Map();
    this.fetched = new Map(); // 版本号 → 这次从发布地址实际下载到的内容指纹
    mkdirSync(this.buildsDir, { recursive: true });
    this.reindex();
  }

  /**
   * 一份产物的来源记录:meta.json 里那一条(首次发布时写的),加上之后追加的 claims/*.json。
   * 同一份内容可以既被当作开发版导入过、又被验签确认是官方某一版 —— 两条都留着,只增不减。
   */
  claimsIn(name, meta) {
    const claims = [{ version: meta.version, signed: !!meta.signed, importedAt: meta.importedAt }];
    const dir = join(this.buildsDir, name, "claims");
    if (!existsSync(dir)) return claims;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const c = JSON.parse(readFileSync(join(dir, f), "utf8"));
        claims.push({ version: c.version, signed: !!c.signed, importedAt: c.importedAt });
      } catch {}
    }
    return claims;
  }

  reindex() {
    this.scannedMtime = statSync(this.buildsDir).mtimeMs;
    this.builds = new Map(); // webHash → { webHash, files, dir, claims, version, signed, importedAt }
    this.assets = new Map(); // assets/<file> → { owner: webHash, shas: Set<内容 sha256> }
    for (const name of readdirSync(this.buildsDir).sort()) {
      if (name.startsWith(".")) continue;
      // meta.json 是「这一份已完整发布」的标记;没有它的目录是老的半成品,不认。
      const metaFile = join(this.buildsDir, name, "meta.json");
      if (!existsSync(metaFile)) continue;
      let meta;
      try { meta = JSON.parse(readFileSync(metaFile, "utf8")); } catch { continue; }
      if (typeof meta.webHash !== "string" || !name.startsWith(meta.webHash)) continue;
      // 同一份内容可能因为并发导入撞上半成品而落在 <hash>~<后缀> 下:内容相同,来源记录合并。
      const b = this.builds.get(meta.webHash) ?? { webHash: meta.webHash, files: meta.files, dir: name, claims: [] };
      b.claims.push(...this.claimsIn(name, meta));
      this.builds.set(meta.webHash, b);
    }
    for (const b of this.builds.values()) {
      const official = b.claims.find((c) => c.signed);
      b.signed = !!official;
      b.version = (official ?? b.claims[0]).version;
      b.importedAt = b.claims[0].importedAt;
      for (const [rel, sha] of Object.entries(b.files)) {
        if (!rel.startsWith("assets/")) continue;
        const a = this.assets.get(rel) ?? { owner: b.webHash, shas: new Set() };
        a.shas.add(sha);
        this.assets.set(rel, a);
      }
    }
  }

  /** 别的进程(管理员在服务跑着时用命令导入)发布或追加了来源记录:builds 目录的 mtime 会变,据此重扫。 */
  fresh() {
    if (statSync(this.buildsDir).mtimeMs !== this.scannedMtime) this.reindex();
  }

  /** 让别的进程知道仓库变了:往 builds/ 里 rename 一个标记文件,builds 目录的 mtime 随之改变。 */
  bump() {
    const tmp = join(this.buildsDir, `.gen-${uniq()}.tmp`);
    writeFileSync(tmp, String(Date.now()));
    renameSync(tmp, join(this.buildsDir, ".gen"));
  }

  /** 往一份已发布的产物追加一条来源记录。只增不改:同一条已经有了就什么也不做。 */
  addClaim(name, claim) {
    const dir = join(this.buildsDir, name, "claims");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${encodeURIComponent(claim.version)}.${claim.signed ? "signed" : "unsigned"}.json`);
    if (existsSync(file)) return;
    const tmp = `${file}.${uniq()}.tmp`;
    writeFileSync(tmp, JSON.stringify(claim));
    renameSync(tmp, file);
    this.bump();
  }

  /**
   * 同一个资源路径在仓库里只有一种内容吗。只决定「能不能跨版本兜底」:vite 的 chunk 文件名带内容
   * hash,正常总是;管理员导入的自编译产物可能有 `assets/main.js` 这种不带 hash 的名字、各版本
   * 内容不同,那种路径不能拿别的版本的内容去顶。
   */
  assetUnambiguous(rel) {
    return (this.assets.get(rel)?.shas.size ?? 0) === 1;
  }

  /** 仓库里验签确认过是官方某个版本号的那份产物。 */
  officialBuildOf(version) {
    return [...this.builds.values()].find((b) => b.claims.some((c) => c.signed && c.version === version)) ?? null;
  }

  list() {
    return [...this.builds.values()].map(({ version, webHash, signed, importedAt, claims }) => ({
      version, webHash, signed, importedAt, claims: claims.map((c) => `${c.version}${c.signed ? "" : "(未签名)"}`),
    }));
  }

  /** 本机报 { version, webHash }。只认 hash;版本号相同而 hash 不同 = 不是那份官方产物。 */
  resolve({ webHash }) {
    if (!webHash) return null;
    this.fresh();
    return this.builds.get(webHash) ?? null;
  }

  /**
   * 导入一个产物包(tar.gz)。签名验不过就拒收,除非管理员显式 allowUnsigned(自己构建的开发版)。
   * 逐文件核 hash、不许多文件少文件、不许路径越界,全部过了才原子地挪进仓库。
   * 返回这份产物的当前视图,外加 claim = 这一次导入核实到的来源(版本号、有没有签名)。
   */
  importBundle(file, { allowUnsigned = false } = {}) {
    const tmp = join(this.dir, `.import-${uniq()}`);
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

      const claim = { version: manifest.version, signed, importedAt: new Date().toISOString() };
      const view = (already) => {
        this.reindex();
        return { ...this.builds.get(webHash), claim, already };
      };
      // 同一份内容已经在了:不动它,只把这一次核实到的来源追加上去(比如先当开发版导入、后来验签
      // 确认是官方某一版),否则「这一版官方内容在不在」永远看不出来。
      this.fresh();
      const existing = this.builds.get(webHash);
      if (existing) {
        if (!existing.claims.some((c) => c.version === claim.version && c.signed === claim.signed)) this.addClaim(existing.dir, claim);
        return view(true);
      }
      // 整份在临时目录里备齐,最后一次 rename 发布:读的一方要么看不见它,要么看见完整的一份。
      const stage = join(tmp, "publish");
      mkdirSync(stage);
      renameSync(filesDir, join(stage, "files"));
      writeFileSync(join(stage, "meta.json"), JSON.stringify({ version: claim.version, webHash, files: manifest.files, signed, importedAt: claim.importedAt }));
      // 依次试 builds/<hash>、<hash>~1 … <hash>~8。占着的要么是别人刚发布的完整产物(rename 顶不掉
      // 非空目录,只会失败;那就是成功,追加来源即可),要么是不带 meta.json 的残留目录 —— 残留不删
      // 也不挪(删除前的那一眼和删除之间,别人可能已经发布),顺延到下一个名字。名字是固定的一串,
      // 所以并发导入落在同一个名字上,只有一个真发布。读的一方按 meta 认,不在乎落在哪个名字。
      for (const name of [webHash, ...Array.from({ length: 8 }, (_, i) => `${webHash}~${i + 1}`)]) {
        try {
          renameSync(stage, join(this.buildsDir, name));
          this.bump();
          return view(false);
        } catch (e) {
          if (!BUSY.has(e.code)) throw e;
          if (existsSync(join(this.buildsDir, name, "meta.json"))) {
            this.addClaim(name, claim);
            return view(true);
          }
        }
      }
      throw new Error(`发布 ${webHash.slice(0, 12)} 失败:目标位置一直被占着`);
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
   * 官方内容从哪知道都算:仓库里验签确认过的那份,或者这一次实际下载到的那份 —— 不靠「仓库里
   * 某个标记有没有更新」去推断下载完没完。没配下载地址时,仓库里已有的官方内容照样拿来比。
   * 返回 null = 这个版本不归它管(开发版 / 没配下载地址又没有官方内容),或者内容对得上。
   */
  ensureOfficial({ version, webHash }) {
    if (!OFFICIAL_VERSION.test(version)) return null;
    this.fresh();
    const known = this.officialBuildOf(version)?.webHash ?? this.fetched.get(version);
    if (known) return known === webHash ? null : { state: "mismatch" };
    if (!this.fetchBase) return null;
    if (this.inflight.has(version)) return { state: "pending" };
    const failed = this.failed.get(version);
    if (failed && Date.now() - failed.at < 60_000) return { state: "failed", error: failed.error };
    const url = `${this.fetchBase}/v${version}/navi-web-${version}.tar.gz`;
    const job = (async () => {
      const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`下载 ${url} 失败:HTTP ${res.status}`);
      const tmpFile = join(this.dir, `.download-${version}-${uniq()}.tar.gz`);
      writeFileSync(tmpFile, Buffer.from(await res.arrayBuffer()));
      try {
        const meta = this.importBundle(tmpFile, { allowUnsigned: false });
        // 发布地址上放错了包:不当成这一版,否则页面永远在「正在准备」。
        if (meta.claim.version !== version) throw new Error(`发布地址上 ${version} 的包里写的是 ${meta.claim.version}`);
        this.fetched.set(version, meta.webHash);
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

  /**
   * 发一个文件。一律 no-cache + 以内容 sha256 为 ETag:浏览器每次带 If-None-Match 来核对,内容
   * 没变回 304(没有正文)。不发永久缓存 —— 「这个路径现在只有一种内容」只是此刻仓库的状态,不是
   * 这个 URL 永远的身份:以后导入一份同名不同内容的产物,已经被永久缓存的旧内容就撤不回来了。
   */
  send(req, res, webHash, rel) {
    const meta = this.builds.get(webHash);
    if (!meta || !meta.files[rel]) return false;
    const etag = `"${meta.files[rel]}"`;
    const headers = {
      "cache-control": "no-cache",
      etag,
      "x-content-type-options": "nosniff",
      "x-navi-web-hash": webHash,
      "x-navi-web-version": meta.version,
    };
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }
    res.writeHead(200, { "content-type": MIME[extname(rel)] ?? "application/octet-stream", ...headers });
    const stream = createReadStream(join(this.buildsDir, meta.dir, "files", rel));
    stream.on("error", (e) => res.destroy(e));
    stream.pipe(res);
    return true;
  }

  /**
   * /assets/* 先在这个人当前那一版里找,找不到再按文件名在全部版本里找:本机升级后,
   * 还开着的旧页面懒加载旧 chunk 不至于 404。只在这个路径全仓库只有一种内容时才跨版本兜底,
   * 有歧义就不猜。
   */
  sendAsset(req, res, webHash, rel) {
    if (this.send(req, res, webHash, rel)) return true;
    const a = this.assets.get(rel);
    return a && this.assetUnambiguous(rel) ? this.send(req, res, a.owner, rel) : false;
  }
}
