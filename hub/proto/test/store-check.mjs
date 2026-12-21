#!/usr/bin/env node
// 产物仓库(web-store.mjs)的单机检查,不用容器:node hub/proto/test/store-check.mjs
//   · 缓存:同名不同内容的两份自编译产物,切换后浏览器核对拿到的是新内容,不会被永久缓存卡住
//   · 并发导入:多个进程同时导入、仓库里还摆着残留目录,已发布的完整产物一刻也不消失
//   · 来源合并:先当开发版导入、再导入同内容的签名包,官方身份要认出来;下载到的内容直接定输赢
// 任何一项不过就非零退出。
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Writable } from "node:stream";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebStore } from "../web-store.mjs";

const PROTO = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = mkdtempSync(join(tmpdir(), "navi-store-check-"));
const failures = [];
const report = (name, ok, detail) => {
  console.log(`  ${ok ? "✓" : "✗"} ${name}${detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
  if (!ok) failures.push(name);
};
const pack = (...a) => execFileSync(process.execPath, [join(PROTO, "pack-web.mjs"), ...a], { encoding: "utf8" });
const pub = join(root, "rel.pub");
pack("--gen-key", join(root, "rel.pem"), pub);
const releasePublicKey = readFileSync(pub, "utf8").trim();

/** 一份假的 web/dist:脚本名不带内容 hash(自编译产物会出现的那种),内容由 marker 区分。 */
function dist(name, marker) {
  const d = join(root, `web-${name}`);
  mkdirSync(join(d, "assets"), { recursive: true });
  writeFileSync(join(d, "assets", "main.js"), `console.log("loaded: ${marker}")\n`);
  writeFileSync(join(d, "index.html"), `<!doctype html><title>${marker}</title><script type="module" src="/assets/main.js"></script>\n`);
  return d;
}
const bundle = (name, version, { signed = false, marker = name } = {}) => {
  const out = join(root, `${name}-${signed ? "signed" : "unsigned"}.tar.gz`);
  if (!existsSync(join(root, `web-${name}`))) dist(name, marker);
  return { file: out, ...JSON.parse(pack(join(root, `web-${name}`), version, out, ...(signed ? ["--key", join(root, "rel.pem")] : []))) };
};

/** 记下 send 写了什么,代替真的 http 响应。 */
function serve(store, webHash, rel, headers = {}) {
  return new Promise((done) => {
    const chunks = [];
    const res = new Writable({ write(c, _e, cb) { chunks.push(c); cb(); } });
    res.writeHead = (status, h) => Object.assign(res, { status, headers: h });
    const finish = (error) => done({ status: res.status, headers: res.headers, body: Buffer.concat(chunks).toString(), error });
    res.on("finish", () => finish());
    res.on("error", finish);
    if (!store.sendAsset({ headers }, res, webHash, rel)) done({ status: 404 });
  });
}

async function cacheCheck() {
  console.log("## 同名不同内容:切换后浏览器核对拿到新内容");
  const store = new WebStore({ dir: join(root, "cache-store"), releasePublicKey });
  const one = bundle("build-one", "dev+one");
  const two = bundle("build-two", "dev+two");
  store.importBundle(one.file, { allowUnsigned: true });
  const first = await serve(store, one.webHash, "assets/main.js");
  report("第一次就不发永久缓存", first.status === 200 && first.headers["cache-control"] === "no-cache" && !/immutable|max-age/.test(JSON.stringify(first.headers)), first.headers["cache-control"]);
  store.importBundle(two.file, { allowUnsigned: true });
  const revalidate = await serve(store, two.webHash, "assets/main.js", { "if-none-match": first.headers.etag });
  report("换成第二份后,浏览器带旧 ETag 核对拿到第二份内容", revalidate.status === 200 && revalidate.body.includes("build-two"), { status: revalidate.status, body: revalidate.body.trim() });
  const same = await serve(store, two.webHash, "assets/main.js", { "if-none-match": revalidate.headers.etag });
  report("内容没变时回 304", same.status === 304, same.status);
  const fallback = await serve(store, "0".repeat(64), "assets/main.js");
  report("同名有两种内容时不跨版本兜底", fallback.status === 404, fallback.status);
}

/** 起 n 个进程同时导入同一个包;另一个进程一直盯着,完整产物一旦出现过就不许再消失。 */
async function concurrentCheck() {
  console.log("## 并发导入:已发布的完整产物不被别的导入删掉");
  const dir = join(root, "race-store");
  const b = bundle("race", "0.4.0", { signed: true });
  // 残留:目录在、完整性标记不在(老版本中途失败留下的),非空。
  mkdirSync(join(dir, "builds", b.webHash, "files"), { recursive: true });
  writeFileSync(join(dir, "builds", b.webHash, "files", "index.html"), "half");
  const storeUrl = new URL("../web-store.mjs", import.meta.url).href;
  const watcher = spawn(process.execPath, ["--input-type=module", "-e", `
    import { WebStore } from ${JSON.stringify(storeUrl)};
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    const s = new WebStore({ dir: ${JSON.stringify(dir)} });
    let seen = false, lost = 0, reads = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 4000) {
      s.reindex();
      const b = s.builds.get(${JSON.stringify(b.webHash)});
      if (b) {
        seen = true;
        try { readFileSync(join(${JSON.stringify(dir)}, "builds", b.dir, "files", "index.html")); reads++; } catch { lost++; }
      } else if (seen) lost++;
    }
    console.log(JSON.stringify({ seen, lost, reads }));
  `], { stdio: ["ignore", "pipe", "inherit"] });
  let watched = "";
  watcher.stdout.on("data", (d) => { watched += d; });
  const importer = `
    import { WebStore } from ${JSON.stringify(storeUrl)};
    const s = new WebStore({ dir: ${JSON.stringify(dir)}, releasePublicKey: ${JSON.stringify(releasePublicKey)} });
    const m = s.importBundle(${JSON.stringify(b.file)});
    console.log(JSON.stringify({ already: m.already, signed: m.signed }));
  `;
  const runs = await Promise.all(Array.from({ length: 8 }, () => new Promise((done) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", importer], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("exit", (code) => done({ code, out: out.trim(), err: err.trim() }));
  })));
  const exitCodes = runs.map((r) => r.code);
  report("8 个并发导入全部成功", exitCodes.every((c) => c === 0), { exitCodes, err: runs.find((r) => r.code)?.err });
  report("只有一个是真发布,其余认作已导入", runs.filter((r) => r.code === 0 && !JSON.parse(r.out).already).length === 1, runs.map((r) => r.out));
  await new Promise((done) => watcher.on("exit", done));
  const w = JSON.parse(watched);
  report("发布之后一直读得到,没有一次消失", w.seen && w.lost === 0, w);
  const store = new WebStore({ dir });
  report("残留目录原样留着,没被删", readFileSync(join(dir, "builds", b.webHash, "files", "index.html"), "utf8") === "half");
  report("发布的那份完整、带签名", store.builds.get(b.webHash)?.signed === true && store.builds.get(b.webHash).dir === `${b.webHash}~1`, store.builds.get(b.webHash)?.dir);
  report("builds 下没有多余的残留临时文件", readdirSync(join(dir, "builds")).every((n) => !n.endsWith(".tmp")));
}

async function provenanceCheck() {
  console.log("## 来源合并:同内容先当开发版、后验签,官方身份认得出来");
  const dir = join(root, "prov-store");
  const d = bundle("official-d", "0.4.1", { signed: true });
  const unsignedD = join(root, "official-d-unsigned.tar.gz");
  pack(join(root, "web-official-d"), "0.4.1", unsignedD);
  const c = bundle("custom-c", "0.4.1");
  const store = new WebStore({ dir, releasePublicKey });
  store.importBundle(unsignedD, { allowUnsigned: true });
  report("只有无签名导入时,不算官方 0.4.1", store.officialBuildOf("0.4.1") === null);
  const again = store.importBundle(d.file);
  report("再导入同内容的签名包:认作已有,但来源合并成官方", again.already === true && again.signed === true && again.claim.signed === true, { already: again.already, signed: again.signed });
  report("没配下载地址时,同版本号不同内容直接判 mismatch", JSON.stringify(store.ensureOfficial({ version: "0.4.1", webHash: c.webHash })) === '{"state":"mismatch"}');
  report("同版本号同内容就是对得上", store.ensureOfficial({ version: "0.4.1", webHash: d.webHash }) === null);
  const other = new WebStore({ dir });
  report("另一个进程重扫后也认得出官方身份", other.officialBuildOf("0.4.1")?.webHash === d.webHash);

  console.log("## 下载到的内容直接定输赢");
  const e = bundle("official-e", "0.4.2", { signed: true });
  const ec = bundle("custom-e", "0.4.2");
  let downloads = 0;
  const http = createServer((req, res) => {
    downloads++;
    if (req.url === "/v0.4.2/navi-web-0.4.2.tar.gz") { res.writeHead(200); res.end(readFileSync(e.file)); } else { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  const fetchStore = new WebStore({ dir: join(root, "fetch-store"), releasePublicKey, fetchBase: `http://127.0.0.1:${http.address().port}` });
  // 先把同内容当开发版导入,复现「旧标记没更新」那条路
  const unsignedE = join(root, "official-e-unsigned.tar.gz");
  pack(join(root, "web-official-e"), "0.4.2", unsignedE);
  fetchStore.importBundle(unsignedE, { allowUnsigned: true });
  const states = [];
  for (let i = 0; i < 20; i++) {
    const st = fetchStore.ensureOfficial({ version: "0.4.2", webHash: ec.webHash });
    states.push(st?.state ?? null);
    if (st?.state === "mismatch") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  http.close();
  report("自编译却沿用官方版本号:下载一次后判 mismatch,不再反复下载", states.at(-1) === "mismatch" && downloads === 1, { states: [...new Set(states)], downloads });
}

try {
  await cacheCheck();
  await concurrentCheck();
  await provenanceCheck();
} catch (e) {
  failures.push(`检查脚本出错:${e.stack}`);
  console.log(`  ✗ 检查脚本出错:${e.stack}`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(failures.length ? `\n结果:${failures.length} 项不过` : "\n结果:全部通过");
process.exit(failures.length ? 1 : 0);
