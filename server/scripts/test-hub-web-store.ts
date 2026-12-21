// Hub 的前端产物仓库（docs/hub.md 5.2、5.3、5.5；hub/web-store.ts、web-bundle.ts、tar.ts、web-fetch.ts），原型
// hub/proto/test/store-check.mjs 改成针对正式实现，外加包格式本身：
//
//   · 包：打包 → 解包往返（含 pax 长路径）；签名验不过、没签名、被改过、多文件、越界路径、链接成员一律拒；
//   · 并发导入：8 个进程同时导入、仓库里摆着残留目录，另一个进程一直读，发布后一次也没读不到，残留原样留着；
//   · 来源合并：同内容先当开发版、后以签名包导入，官方身份认得出来，另一个进程重扫后也认得出；
//   · 下载：自编译却沿用官方版本号，下载一次后判 mismatch、不再反复下载；下载失败一分钟内不重试；发布地址上
//     版本号对不上按失败算；
//   · 清理：只清自编译、不在最近 5 份里、30 天没被请求过的，官方和随 Hub 安装的不清；
//   · 随 Hub 安装的前端：构建身份对得上才收，对不上（正在重新构建）不收。
//
// 跑法：npm -w server run test:hub-web-store
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { webManifestCanonical } from "@navi/shared/hub";
import { webBuildManifest } from "@navi/shared/web-build";
import { packTarGz, unpackTarGz } from "../src/hub/tar.js";
import { packWebBundle } from "../src/hub/web-bundle.js";
import { OfficialFetcher } from "../src/hub/web-fetch.js";
import { WebStore } from "../src/hub/web-store.js";
import { seedBundledWeb } from "../src/hub/bundled-web.js";

const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href;
const storeModule = pathToFileURL(fileURLToPath(new URL("../src/hub/web-store.ts", import.meta.url))).href;
const root = mkdtempSync(join(tmpdir(), "navi-hub-store-"));
const release = generateKeyPairSync("ed25519");
const releasePublicKey = release.publicKey.export({ type: "spki", format: "der" }).toString("base64");
process.env.NAVI_HUB_RELEASE_PUBKEY = releasePublicKey;

function dist(name: string, marker: string, asset = "assets/main.js"): string {
  const dir = join(root, "dists", name);
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, ...asset.split("/")), `console.log(${JSON.stringify(marker)})\n`);
  writeFileSync(join(dir, "index.html"), `<!doctype html><title>${marker}</title><script type="module" src="/${asset}"></script>\n`);
  return dir;
}

function bundle(name: string, version: string, options: { signed?: boolean; marker?: string; asset?: string } = {}) {
  const dir = dist(name, options.marker ?? name, options.asset);
  const manifest = webBuildManifest(dir, { version, commit: null });
  const signature = options.signed ? sign(null, Buffer.from(webManifestCanonical(JSON.stringify(manifest))), release.privateKey).toString("base64") : undefined;
  return { dir, manifest, webHash: manifest.webHash, gz: packWebBundle({ dist: dir, manifest, signature }) };
}

const imports = (allowUnsigned: boolean, source: "cli" | "download" = "cli") => ({ allowUnsigned, releasePublicKey, source, by: "test" });

try {
  // ── 包格式 ─────────────────────────────────────────────────────────────────
  {
    const long = `assets/${"x".repeat(180)}/${"y".repeat(120)}.js`;
    const entries = [{ path: "a.txt", data: Buffer.from("A") }, { path: long, data: Buffer.from("long") }, { path: "中文/名字.txt", data: Buffer.from("中") }];
    assert.deepEqual(unpackTarGz(packTarGz(entries)).map((e) => [e.path, e.data.toString()]), entries.map((e) => [e.path, e.data.toString()]), "打包解包往返，长路径走 pax");

    const store = new WebStore(join(root, "format-store"));
    const good = bundle("good", "0.5.0", { signed: true });
    const refuse = (gz: Buffer, why: RegExp, allowUnsigned = false) =>
      assert.throws(() => store.importBundle(gz, imports(allowUnsigned)), why);
    refuse(bundle("unsigned", "0.5.0").gz, /没有发布签名.*--allow-unsigned/);
    const other = generateKeyPairSync("ed25519");
    const forged = bundle("forged", "0.5.0");
    const forgedSig = sign(null, Buffer.from(webManifestCanonical(JSON.stringify(forged.manifest))), other.privateKey).toString("base64");
    refuse(packWebBundle({ dist: forged.dir, manifest: forged.manifest, signature: forgedSig }), /发布签名验不过/);
    const members = unpackTarGz(good.gz);
    const tamper = members.map((e) => e.path === "files/index.html" ? { ...e, data: Buffer.from("<script>steal()</script>") } : e);
    refuse(packTarGz(tamper), /文件内容与 manifest 不符：index\.html/);
    refuse(packTarGz([...members, { path: "files/extra.js", data: Buffer.from("x") }]), /不一致/);
    refuse(packTarGz([...members, { path: "files/../escape", data: Buffer.from("x") }]), /越界路径/, true);
    refuse(packTarGz([...members, { path: "other.txt", data: Buffer.from("x") }]), /manifest 之外/);
    // 一个符号链接成员（类型 2）：拿正常的头改类型位、重算校验和。
    const linkTar = (() => {
      const raw = gunzipSync(packTarGz([{ path: "files/link", data: Buffer.alloc(0) }]));
      raw[156] = "2".charCodeAt(0);
      raw.fill(" ", 148, 156);
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += raw[i]!;
      raw.write(`${sum.toString(8).padStart(6, "0")}\u0000 `, 148, "utf8");
      return gzipSync(raw);
    })();
    assert.throws(() => unpackTarGz(linkTar), /不收的成员/, "链接成员一律拒");
    assert.throws(() => store.importBundle(Buffer.from("not a tarball"), imports(true)), /解压失败/);
    const imported = store.importBundle(good.gz, imports(false));
    assert.equal(imported.already, false);
    assert.equal(imported.build.signed, true);
    assert.equal(store.officialBuildOf("0.5.0")?.webHash, good.webHash);
    assert.deepEqual(readdirSync(store.dir).filter((name) => name.startsWith(".import-")), [], "临时目录收干净了");
  }

  // ── 并发导入：已发布的完整产物不被别的导入删掉 ─────────────────────────────────────
  {
    const dir = join(root, "race-store");
    const b = bundle("race", "0.4.0", { signed: true });
    // 残留：目录在、完整性标记不在（老版本中途失败留下的），非空。
    mkdirSync(join(dir, "builds", b.webHash, "files"), { recursive: true });
    writeFileSync(join(dir, "builds", b.webHash, "files", "index.html"), "half");
    const bundleFile = join(root, "race.tar.gz");
    const stopFile = join(root, "race.stop");
    writeFileSync(bundleFile, b.gz);
    const node = (code: string) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(process.execPath, ["--import", tsx, "--input-type=module", "-e", code], {
        stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NAVI_DATA_DIR: join(root, "race-data") },
      });
      let out = "", err = "";
      child.stdout.on("data", (d) => { out += d; });
      child.stderr.on("data", (d) => { err += d; });
      child.on("exit", (exit) => resolve({ code: exit, out: out.trim(), err: err.trim() }));
    });
    const watcher = node(`
      import { WebStore } from ${JSON.stringify(storeModule)};
      import { existsSync, readFileSync } from "node:fs";
      const s = new WebStore(${JSON.stringify(dir)});
      let seen = false, lost = 0, reads = 0;
      const t0 = Date.now();
      while (!existsSync(${JSON.stringify(stopFile)}) && Date.now() - t0 < 60_000) {
        s.reindex();
        const b = s.resolve(${JSON.stringify(b.webHash)});
        if (b) { seen = true; try { readFileSync(s.filePath(b, "index.html")); reads++; } catch { lost++; } }
        else if (seen) lost++;
      }
      console.log(JSON.stringify({ seen, lost, reads }));
    `);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const importer = `
      import { WebStore } from ${JSON.stringify(storeModule)};
      import { readFileSync } from "node:fs";
      const s = new WebStore(${JSON.stringify(dir)});
      const m = s.importBundle(readFileSync(${JSON.stringify(bundleFile)}), { allowUnsigned: false, releasePublicKey: ${JSON.stringify(releasePublicKey)}, source: "cli", by: "p" + process.pid });
      console.log(JSON.stringify({ already: m.already, signed: m.build.signed }));
    `;
    const runs = await Promise.all(Array.from({ length: 8 }, () => node(importer)));
    assert.ok(runs.every((r) => r.code === 0), `8 个并发导入全部成功：${runs.find((r) => r.code)?.err}`);
    // 发布之后再读一会儿，然后叫它停。
    await new Promise((resolve) => setTimeout(resolve, 500));
    writeFileSync(stopFile, "");
    assert.equal(runs.filter((r) => !JSON.parse(r.out).already).length, 1, `只有一个是真发布：${runs.map((r) => r.out)}`);
    const watched = JSON.parse((await watcher).out);
    assert.ok(watched.seen && watched.lost === 0 && watched.reads > 0, `发布之后一直读得到，没有一次消失：${JSON.stringify(watched)}`);
    const store = new WebStore(dir);
    assert.equal(readFileSync(join(dir, "builds", b.webHash, "files", "index.html"), "utf8"), "half", "残留目录原样留着，没被删");
    const published = store.resolve(b.webHash)!;
    assert.equal(published.dir, `${b.webHash}~1`, "顺延到固定的备用名");
    assert.equal(published.signed, true);
    assert.equal(published.claims.length, 8, "8 个进程各留下一条来源（by 不同）");
    assert.ok(readdirSync(join(dir, "builds")).every((name) => !name.endsWith(".tmp")), "没有残留的临时文件");
  }

  // ── 来源合并 ───────────────────────────────────────────────────────────────
  {
    const dir = join(root, "prov-store");
    const d = bundle("official-d", "0.4.1", { signed: true });
    const unsignedD = packWebBundle({ dist: d.dir, manifest: d.manifest });
    const custom = bundle("custom-c", "0.4.1");
    const store = new WebStore(dir);
    store.importBundle(unsignedD, imports(true));
    assert.equal(store.officialBuildOf("0.4.1"), null, "只有未签名的导入时，不算官方 0.4.1");
    const again = store.importBundle(d.gz, imports(false));
    assert.equal(again.already, true, "同内容认作已有，不重复存");
    assert.equal(again.build.signed, true, "来源合并成官方");
    assert.equal(again.build.claims.length, 2);
    const fetcher = new OfficialFetcher(store, async () => "http://127.0.0.1:9");
    assert.deepEqual(await fetcher.ensure({ version: "0.4.1", webHash: custom.webHash }), { state: "mismatch" }, "同版本号不同内容直接判 mismatch，不去下载");
    assert.equal(await fetcher.ensure({ version: "0.4.1", webHash: d.webHash }), null, "同版本号同内容就是对得上");
    assert.equal(await fetcher.ensure({ version: "dev+abc", webHash: custom.webHash }), null, "开发版不归下载管");
    assert.equal(new WebStore(dir).officialBuildOf("0.4.1")?.webHash, d.webHash, "另一个进程重扫后也认得出官方身份");
  }

  // ── 下载 ───────────────────────────────────────────────────────────────────
  {
    const e = bundle("official-e", "0.4.2", { signed: true });
    const custom = bundle("custom-e", "0.4.2");
    const wrong = bundle("wrong-version", "0.4.9", { signed: true });
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url!);
      if (req.url === "/v0.4.2/navi-web-0.4.2.tar.gz") { res.writeHead(200); res.end(e.gz); return; }
      if (req.url === "/v0.4.3/navi-web-0.4.3.tar.gz") { res.writeHead(200); res.end(wrong.gz); return; }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const store = new WebStore(join(root, "fetch-store"));
    // 先把同内容当开发版导入：复现「旧标记没更新」那条路，下载到的内容要直接定输赢。
    store.importBundle(packWebBundle({ dist: e.dir, manifest: e.manifest }), imports(true));
    const fetcher = new OfficialFetcher(store, async () => base);
    const states: (string | null)[] = [];
    for (let i = 0; i < 40; i++) {
      const state = await fetcher.ensure({ version: "0.4.2", webHash: custom.webHash });
      states.push(state?.state ?? null);
      if (state?.state === "mismatch") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(states.at(-1), "mismatch", `自编译却沿用官方版本号：下载一次后判 mismatch（${[...new Set(states)]}）`);
    assert.equal(hits.filter((h) => h.includes("0.4.2")).length, 1, "只下载了一次");
    assert.equal(store.officialBuildOf("0.4.2")?.webHash, e.webHash);

    const waitState = async (version: string) => {
      for (let i = 0; i < 40; i++) {
        const state = await fetcher.ensure({ version, webHash: "f".repeat(64) });
        if (state?.state === "failed") return state;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return null;
    };
    const missing = await waitState("0.4.7");
    assert.match((missing as { error: string })?.error ?? "", /HTTP 404/, "发布地址没有这一版：如实说下载失败");
    const before = hits.length;
    assert.equal((await fetcher.ensure({ version: "0.4.7", webHash: "f".repeat(64) }))?.state, "failed", "一分钟内不重试");
    assert.equal(hits.length, before);
    const mislabeled = await waitState("0.4.3");
    assert.match((mislabeled as { error: string })?.error ?? "", /0\.4\.3 的包里写的是 0\.4\.9/, "发布地址上放错了包，按下载失败算");
    server.close();
  }

  // ── 清理 ───────────────────────────────────────────────────────────────────
  {
    const store = new WebStore(join(root, "prune-store"));
    const official = bundle("prune-official", "0.6.0", { signed: true });
    store.importBundle(official.gz, imports(false));
    const customs = Array.from({ length: 7 }, (_, i) => bundle(`prune-custom-${i}`, `dev+${i}`));
    for (const c of customs) {
      store.importBundle(c.gz, imports(true));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const day = 86_400_000;
    const later = Date.now() + 40 * day;
    // 最旧那两份不在最近 5 份里：一份 40 天前之后再没人请求过（该清），一份刚被请求过（留着）。
    store.noteUsed(customs[1]!.webHash);
    utimesSync(join(store.dir, "usage", customs[1]!.webHash), new Date(later - day), new Date(later - day));
    assert.deepEqual(store.prune(later), [customs[0]!.webHash], "只清自编译、不在最近 5 份里、30 天没人请求的那一份");
    assert.equal(store.resolve(customs[0]!.webHash), null);
    assert.ok(store.resolve(customs[1]!.webHash), "最近被请求过的留着");
    assert.ok(store.resolve(official.webHash), "官方的不清");
    assert.deepEqual(store.prune(later), [], "再跑一遍没有可清的");
  }

  // ── 随 Hub 安装的前端 ────────────────────────────────────────────────────────
  {
    const store = new WebStore(join(root, "bundled-store"));
    const webRoot = join(root, "hub-web-root");
    const dir = dist("bundled", "hub-own");
    mkdirSync(webRoot, { recursive: true });
    rmSync(join(webRoot, "dist"), { recursive: true, force: true });
    assert.equal(seedBundledWeb(store, webRoot), null, "没有构建好的前端就不收");
    const { cpSync } = await import("node:fs");
    cpSync(dir, join(webRoot, "dist"), { recursive: true });
    const manifest = webBuildManifest(join(webRoot, "dist"), { version: "0.7.0", commit: null });
    writeFileSync(join(webRoot, "build-manifest.json"), JSON.stringify(manifest));
    assert.equal(seedBundledWeb(store, webRoot), manifest.webHash, "收进来了，回它的指纹");
    const own = store.resolve(manifest.webHash)!;
    assert.equal(own.bundled, true);
    assert.equal(own.claims[0]!.source, "bundled");
    assert.equal(seedBundledWeb(store, webRoot), manifest.webHash, "再起一次只追加来源（这里没有新来源），不重复存");
    writeFileSync(join(webRoot, "dist", "index.html"), "rebuilding…");
    const other = new WebStore(join(root, "bundled-store-2"));
    assert.equal(seedBundledWeb(other, webRoot), null, "构建身份对不上（正在重新构建）就不收");
  }

  console.log("✓ hub-web-store：包格式与核对、8 进程并发导入不丢、来源合并、下载判 mismatch/失败不重试/版本对不上、自编译清理、随 Hub 安装的前端");
} finally {
  rmSync(root, { recursive: true, force: true });
}

