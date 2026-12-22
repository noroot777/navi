// Hub 的前端产物仓库（docs/hub.md 5.2、5.5）：页面代码只从这里出，绝不从本机取。
//
// 按 webHash 存目录：同一个版本号底下若内容不同（本机改过、自己构建的开发版），hash 对不上就当没有这一版
// —— 版本号只是给人看的标签和下载地址的一部分，真正的对齐判据是内容 hash。
//
// 仓库的不变量：**带 meta.json 的产物目录一经发布，不会被改写或挪走。** 导入（命令行、自动下载、本机设置
// 上传、随 Hub 安装的那一份都是同一段代码）只做两种写：
//   · 把在临时目录里备齐的整份 rename 进 builds/ —— rename 顶不掉非空目录，撞上别人刚发布的完整产物只会
//     失败（那就算成功），不会覆盖；
//   · 往已发布的产物里**追加**来源记录（claims/），每条一个文件，先写临时文件再 rename，只增不改。
// 没有任何「先看一眼、再删」的步骤，并发导入删不掉别人刚发布成功的产物；不带 meta.json 的残留目录也不删，
// 它挡着的名字顺延（publish）。唯一的删除是 prune：自己构建、不在最近 5 份里、30 天没有浏览器请求过的。
//
// rename 只让「搬走」这一下原子，不让「它仍然该删」原子：清理看完一眼、动手之前，另一个进程可能刚给它
// 追加了官方来源，或者刚有浏览器请求过它。所以四种写 —— 发布、追加来源、记使用时间、清理 —— 都在同一把
// 跨进程短锁里做（exclusive，resource-claim.ts 那把），各自的判据在锁里重读一遍再动手。锁只持有几毫秒：
// 解包写临时目录、删回收站这些重活都在锁外。等锁不同步卡住：服务里一个页面请求要记使用时间时，另一个进程
// （命令行导入）正占着锁，整个服务的事件循环不能跟着停 —— 所以只试一次，拿不到就让出去、隔一会儿再试，
// 这几个写操作因此都是 async。
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HubWebBuildView, HubWebClaim, HubWebSource } from "@navi/shared/hub";
import { sha256Hex } from "@navi/shared/web-build";
import type { WebBuildManifest } from "@navi/shared/web-identity";
import { DATA_DIR } from "../paths.js";
import { canonicalResourceKey, ResourceClaimError, withResourceClaim } from "../resource-claim.js";
import { readWebBundle, verifyWebBundle, WebBundleError } from "./web-bundle.js";

/** 产物仓库在数据目录下。服务和 `navi hub import-web` 等命令读写的是同一个。 */
export const hubWebStoreDir = (): string => join(DATA_DIR, "hub-web");

const uniq = (): string => `${process.pid}-${randomBytes(4).toString("hex")}`;
const BUSY = new Set(["ENOTEMPTY", "EEXIST", "EISDIR", "ENOTDIR", "EPERM"]);
/** 自编译产物的留存：最近这么多份一律留着，其余的这么久没人请求就清掉（5.5）。 */
const KEEP_RECENT_UNOFFICIAL = 5;
const UNUSED_DAYS = 30;
/** 等仓库锁最多这么久（异步地隔一会儿试一次）。锁只该持有几毫秒，等这么久还拿不到就是持有者卡住了。 */
const LOCK_WAIT_MS = 15_000;
/** 「被请求过」最多这么久落一次盘：每个资源请求都去碰一下文件不值当。 */
const USAGE_WRITE_EVERY_MS = 10 * 60_000;

export type StoredBuild = {
  webHash: string;
  files: Record<string, string>;
  /** 落在 builds/ 下的目录名。并发导入撞上残留时同一份内容会落在 `<hash>~<n>` 下，读的时候合并。 */
  dir: string;
  dirs: string[];
  claims: HubWebClaim[];
  version: string;
  signed: boolean;
  /** 随 Hub 安装的那一份（不清理）。 */
  bundled: boolean;
  importedAt: string;
  bytes: number;
};

type Meta = { version: string; webHash: string; files: Record<string, string>; bytes: number; claim: HubWebClaim };

export type ImportOutcome = { build: StoredBuild; claim: HubWebClaim; already: boolean };

export class WebStoreError extends Error {}

export class WebStore {
  readonly buildsDir: string;
  private readonly usageDir: string;
  private scanned = "";
  private builds = new Map<string, StoredBuild>();
  /** `assets/<文件>` → 拥有它的那份 + 全仓库里这个路径出现过的内容。 */
  private assets = new Map<string, { owner: string; shas: Set<string> }>();
  private readonly usageWritten = new Map<string, number>();
  private readonly listeners = new Set<() => void>();

  private readonly lockKey: string;

  constructor(readonly dir: string) {
    this.buildsDir = join(dir, "builds");
    this.usageDir = join(dir, "usage");
    mkdirSync(this.buildsDir, { recursive: true });
    mkdirSync(this.usageDir, { recursive: true });
    this.lockKey = canonicalResourceKey(this.buildsDir);
    this.reindex();
  }

  /** 仓库写操作的跨进程互斥（见文件头）。`body` 是同步的一小段；不可重入：里面别再调 exclusive。 */
  private async exclusive<T>(note: string, body: () => T): Promise<T> {
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (let wait = 10; ; wait = Math.min(wait * 2, 200)) {
      try {
        return withResourceClaim([this.lockKey], `Hub 产物仓库：${note}`, body, { budgetMs: 0 });
      } catch (error) {
        if (!(error instanceof ResourceClaimError)) throw error;
        if (Date.now() >= deadline) throw new WebStoreError(error.message);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  /** 这个进程里有一份新产物发布了（或者追加了来源）。隧道那一层据此告诉本机「Hub 上有你这份前端了」。 */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private claimsIn(name: string, meta: Meta): HubWebClaim[] {
    const claims = [meta.claim];
    const dir = join(this.buildsDir, name, "claims");
    if (!existsSync(dir)) return claims;
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith(".json")) continue;
      try { claims.push(JSON.parse(readFileSync(join(dir, file), "utf8")) as HubWebClaim); } catch { /* 写到一半的临时文件不会是 .json */ }
    }
    return claims;
  }

  private stamp(): string {
    const stat = statSync(this.buildsDir);
    return `${stat.mtimeMs}:${stat.ino}`;
  }

  reindex(): void {
    this.scanned = this.stamp();
    const builds = new Map<string, StoredBuild>();
    for (const name of readdirSync(this.buildsDir).sort()) {
      if (name.startsWith(".")) continue;
      // meta.json 是「这一份已完整发布」的标记；没有它的目录是半成品，不认。
      let meta: Meta;
      try { meta = JSON.parse(readFileSync(join(this.buildsDir, name, "meta.json"), "utf8")) as Meta; } catch { continue; }
      if (typeof meta.webHash !== "string" || !name.startsWith(meta.webHash) || !meta.claim) continue;
      const build = builds.get(meta.webHash) ?? {
        webHash: meta.webHash, files: meta.files, dir: name, dirs: [], claims: [], version: meta.version, signed: false,
        bundled: false, importedAt: meta.claim.importedAt, bytes: meta.bytes ?? 0,
      };
      build.dirs.push(name);
      build.claims.push(...this.claimsIn(name, meta));
      builds.set(meta.webHash, build);
    }
    const assets = new Map<string, { owner: string; shas: Set<string> }>();
    for (const build of builds.values()) {
      const official = build.claims.find((claim) => claim.signed);
      build.signed = !!official;
      build.bundled = build.claims.some((claim) => claim.source === "bundled");
      build.version = (official ?? build.claims[0]!).version;
      build.importedAt = build.claims.map((claim) => claim.importedAt).sort()[0]!;
      for (const [rel, sha] of Object.entries(build.files)) {
        if (!rel.startsWith("assets/")) continue;
        const seen = assets.get(rel) ?? { owner: build.webHash, shas: new Set<string>() };
        seen.shas.add(sha);
        assets.set(rel, seen);
      }
    }
    this.builds = builds;
    this.assets = assets;
  }

  /** 别的进程（管理员在服务跑着时用命令导入）发布或追加了来源：builds 目录的 mtime 会变，据此重扫。 */
  fresh(): void {
    if (this.stamp() !== this.scanned) this.reindex();
  }

  /** 让别的进程知道仓库变了：往 builds/ 里 rename 一个标记文件，builds 目录的 mtime 随之改变。 */
  private bump(): void {
    const tmp = join(this.buildsDir, `.gen-${uniq()}.tmp`);
    writeFileSync(tmp, String(Date.now()));
    renameSync(tmp, join(this.buildsDir, ".gen"));
    this.reindex();
    for (const listener of this.listeners) {
      try { listener(); } catch (error) { console.warn("[navi] 产物仓库通知出错:", error); }
    }
  }

  resolve(webHash: string | null | undefined): StoredBuild | null {
    if (!webHash) return null;
    this.fresh();
    return this.builds.get(webHash) ?? null;
  }

  has(webHash: string): boolean {
    return !!this.resolve(webHash);
  }

  /** 仓库里验签确认过是官方这个版本号的那一份。 */
  officialBuildOf(version: string): StoredBuild | null {
    this.fresh();
    return [...this.builds.values()].find((build) => build.claims.some((claim) => claim.signed && claim.version === version)) ?? null;
  }

  /**
   * 同一个资源路径在仓库里只有一种内容时，才能拿别的版本的那份去顶（sendAsset 的跨版本兜底）。vite 的
   * chunk 文件名带内容 hash，正常总是；管理员导入的自编译产物可能有 `assets/main.js` 这种名字、各版本内容不同。
   */
  assetOwner(rel: string): string | null {
    const seen = this.assets.get(rel);
    return seen && seen.shas.size === 1 ? seen.owner : null;
  }

  filePath(build: StoredBuild, rel: string): string {
    return join(this.buildsDir, build.dir, "files", ...rel.split("/"));
  }

  list(): HubWebBuildView[] {
    this.fresh();
    return [...this.builds.values()].sort((a, b) => b.importedAt.localeCompare(a.importedAt)).map((build) => this.view(build));
  }

  view(build: StoredBuild): HubWebBuildView {
    return {
      webHash: build.webHash, version: build.version, signed: build.signed, files: Object.keys(build.files).length, bytes: build.bytes,
      importedAt: build.importedAt, lastUsedAt: this.lastUsedAt(build.webHash), claims: build.claims,
    };
  }

  /** 浏览器请求了这份产物的页面或资源（清理的判据，5.5）。 */
  async noteUsed(webHash: string): Promise<void> {
    const last = this.usageWritten.get(webHash) ?? 0;
    if (Date.now() - last < USAGE_WRITE_EVERY_MS) return;
    this.usageWritten.set(webHash, Date.now());
    const file = join(this.usageDir, webHash);
    try {
      await this.exclusive("记使用时间", () => {
        // 锁里再看一眼：已经被清掉的就不留一个孤零零的使用记录。
        this.reindex();
        if (!this.builds.has(webHash)) return;
        if (!existsSync(file)) writeFileSync(file, "");
        const at = new Date();
        utimesSync(file, at, at);
      });
    } catch (error) {
      this.usageWritten.delete(webHash);
      console.warn("[navi] 记产物使用时间失败:", (error as Error).message);
    }
  }

  private lastUsedAt(webHash: string): string | null {
    try { return statSync(join(this.usageDir, webHash)).mtime.toISOString(); } catch { return null; }
  }

  /**
   * 导入一个产物包。签名验不过就拒收，除非调用方显式 allowUnsigned（管理员导入自己构建的前端）；逐项核对
   * 全部通过才发布（web-bundle.ts verifyWebBundle）。
   */
  async importBundle(gz: Buffer, options: { allowUnsigned: boolean; releasePublicKey: string; source: HubWebSource; by: string }): Promise<ImportOutcome> {
    let bundle;
    let signed: boolean;
    try {
      bundle = readWebBundle(gz);
      ({ signed } = verifyWebBundle(bundle, options));
    } catch (error) {
      if (error instanceof WebBundleError) throw new WebStoreError(error.message);
      throw error;
    }
    const claim: HubWebClaim = { version: bundle.manifest.version, signed, source: options.source, by: options.by, importedAt: new Date().toISOString() };
    return this.publish(bundle.manifest, bundle.files, claim);
  }

  /** 随 Hub 安装的那一份前端（它自己的 web/dist）。文件按构建身份逐个核过才收：构建到一半的不收。 */
  async importBundled(dist: string, manifest: WebBuildManifest): Promise<ImportOutcome> {
    const files = new Map<string, Buffer>();
    for (const rel of Object.keys(manifest.files)) {
      const data = readFileSync(join(dist, ...rel.split("/")));
      if (sha256Hex(data) !== manifest.files[rel]) throw new WebStoreError(`Hub 自带的前端和它的构建身份对不上（${rel}）：正在重新构建？`);
      files.set(rel, data);
    }
    const claim: HubWebClaim = { version: manifest.version, signed: false, source: "bundled", by: "", importedAt: new Date().toISOString() };
    return this.publish(manifest, files, claim);
  }

  private async publish(manifest: WebBuildManifest, files: Map<string, Buffer>, claim: HubWebClaim): Promise<ImportOutcome> {
    const webHash = manifest.webHash;
    // 同一份内容已经在了：不动它，只把这一次核实到的来源追加上去（比如先当开发版导入、后来验签确认是官方
    // 某一版），否则「这一版的官方内容在不在」永远看不出来（5.3 会一直停在「正在准备」）。「在不在」和追加
    // 在同一把锁里，清理插不进中间。
    const appended = await this.exclusive("追加来源", () => this.appendIfPresent(webHash, claim));
    if (appended) return appended;
    const stage = join(this.dir, `.import-${uniq()}`);
    try {
      let bytes = 0;
      for (const [rel, data] of files) {
        const target = join(stage, "files", ...rel.split("/"));
        mkdirSync(join(target, ".."), { recursive: true });
        writeFileSync(target, data);
        bytes += data.length;
      }
      const meta: Meta = { version: manifest.version, webHash, files: manifest.files, bytes, claim };
      writeFileSync(join(stage, "meta.json"), JSON.stringify(meta));
      // 依次试 builds/<hash>、<hash>~1 … <hash>~8。备齐的工夫里别人可能已经发布了同一份，锁里先看一眼，在就
      // 只追加来源。占着名字的要么是别人的完整产物（rename 顶不掉非空目录，只会失败），要么是不带 meta.json
      // 的残留目录 —— 残留不删也不挪，顺延到下一个名字。读的一方按 meta 认，不在乎落在哪个名字。
      return await this.exclusive("发布", () => {
        const raced = this.appendIfPresent(webHash, claim);
        if (raced) return raced;
        for (const name of [webHash, ...Array.from({ length: 8 }, (_, i) => `${webHash}~${i + 1}`)]) {
          try {
            renameSync(stage, join(this.buildsDir, name));
            this.bump();
            return { build: this.builds.get(webHash)!, claim, already: false };
          } catch (error) {
            if (!BUSY.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
          }
        }
        throw new WebStoreError(`发布 ${webHash.slice(0, 12)} 失败：目标位置一直被占着`);
      });
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }

  /** 锁里调：重扫一遍，这份内容已发布就追加来源并回结果，没有回 null。 */
  private appendIfPresent(webHash: string, claim: HubWebClaim): ImportOutcome | null {
    this.reindex();
    const existing = this.builds.get(webHash);
    if (!existing) return null;
    this.addClaim(existing, claim);
    return { build: this.builds.get(webHash)!, claim, already: true };
  }

  /** 往一份已发布的产物追加一条来源记录。只增不改：同样的一条已经有了就什么也不做。锁里调。 */
  private addClaim(build: StoredBuild, claim: HubWebClaim): void {
    const same = (c: HubWebClaim) => c.version === claim.version && c.signed === claim.signed && c.source === claim.source && c.by === claim.by;
    if (build.claims.some(same)) return;
    const key = createHash("sha256").update(JSON.stringify([claim.version, claim.signed, claim.source, claim.by])).digest("hex").slice(0, 24);
    const dir = join(this.buildsDir, build.dir, "claims");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${key}.json`);
    if (existsSync(file)) return;
    const tmp = join(dir, `.${key}.${uniq()}.tmp`);
    writeFileSync(tmp, JSON.stringify(claim));
    renameSync(tmp, file);
    this.bump();
  }

  /**
   * 清掉自己构建的、不在最近 5 份里、30 天里没被任何浏览器请求过（页面和资源都算）的产物（5.5）。判据看
   * 浏览器实际有没有在用，不看在线本机报的是哪一版：本机升级后，还开着的旧页面照样要懒加载旧版本的资源。
   * 先把目录整个挪出 builds/（读的一方要么看得见完整的一份，要么看不见），再删。回清掉了哪几份。
   */
  async prune(now = Date.now()): Promise<string[]> {
    const trash: string[] = [];
    const removed = await this.exclusive("清理", () => {
      // 上一次没删干净的回收站（I/O、权限出错）这次接着删。它们已经不在 builds/ 里，谁也不读。
      for (const name of readdirSync(this.dir)) if (name.startsWith(".trash-")) trash.push(join(this.dir, name));
      // 判据（有没有官方来源、最近有没有被请求）在锁里现读，不用锁外早先扫到的。
      this.reindex();
      const unofficial = [...this.builds.values()].filter((build) => !build.signed && !build.bundled)
        .sort((a, b) => b.importedAt.localeCompare(a.importedAt));
      const gone: string[] = [];
      for (const build of unofficial.slice(KEEP_RECENT_UNOFFICIAL)) {
        const lastUsed = Date.parse(this.lastUsedAt(build.webHash) ?? build.importedAt);
        if (now - lastUsed < UNUSED_DAYS * 86_400_000) continue;
        for (const name of build.dirs) {
          const target = join(this.dir, `.trash-${uniq()}`);
          try {
            renameSync(join(this.buildsDir, name), target);
            trash.push(target);
          } catch (error) {
            console.warn(`[navi] 清理产物 ${name} 失败:`, (error as Error).message);
          }
        }
        rmSync(join(this.usageDir, build.webHash), { force: true });
        gone.push(build.webHash);
      }
      if (gone.length) this.bump();
      return gone;
    });
    // 一份删不掉不影响别的，留着下一次清理再删。
    for (const target of trash) {
      try {
        rmSync(target, { recursive: true, force: true });
      } catch (error) {
        console.warn(`[navi] 删产物回收站 ${target} 失败，下次清理再试:`, (error as Error).message);
      }
    }
    return removed;
  }
}
