// 构建版本身份（docs/hub.md 5.1）：前端产物的指纹怎么算、本机怎么报。
//   · 同样的产物算出同一个指纹：换目录、换写入顺序、换修改时间都不变；版本号和提交号不进指纹；
//     算法与原型 hub/proto/web-store.mjs 的 webHashOf 一致（钉一个固定向量）；
//   · 改动任意一个文件（改一个字节、改名、加一个、删一个、清空）指纹都变；
//   · 本机读 web/build-manifest.json：没有、坏的、指纹形状不对都报不出（null），重新构建换了一份马上读到新的；
//   · 交出 index.html 时盖指纹 meta：文档字节和身份里记的 index.html 对上才盖指纹，构建到一半（没有身份、
//     或磁盘上已经是另一代）盖空串，让页面知道「认不出」而不是「不用比」；每个接口响应头带指纹，被拒的也带；
//   · 真服务的 /api/health：本机直连的 instance 段带 version、webHash，和磁盘上那份构建身份一致。
//
// 跑法：npm -w server run test:web-build-identity
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Hono } from "hono";
import { webBuildManifest, webHashOf } from "@navi/shared/web-build";
import { WEB_BUILD_MANIFEST_FILE, WEB_HASH_META } from "@navi/shared/web-identity";
import { CODE_DIR } from "../src/data-root.js";
import { currentWebBuild, pageWebHash, stampWebHash, webBuildReader, webHashHeader } from "../src/web-build.js";

const root = mkdtempSync(join(tmpdir(), "navi-web-build-identity-"));
const label = { version: "dev+0000000", commit: null };

/** 一份像样的 dist：入口、分块、样式、深一层的目录、点开头的入口清单（asset-retention.ts 写的那个）。 */
const FIXTURE: Record<string, string> = {
  "index.html": "<!doctype html><html><head><title>Navi</title></head><body></body></html>\n",
  "assets/index-a1.js": "console.log('entry');\n",
  "assets/index-b2.css": "body{margin:0}\n",
  "assets/lazy/Terminal-c3.js": "export const t = 1;\n",
  ".entry-assets.json": "[\"assets/index-a1.js\"]",
};

function writeTree(dir: string, files: Record<string, string>, order = Object.keys(files)): void {
  for (const rel of order) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), files[rel]!);
  }
}

function freshTree(name: string, files: Record<string, string> = FIXTURE): string {
  const dir = join(root, name);
  writeTree(dir, files);
  return dir;
}

try {
  // ── 同样的产物，同一个指纹 ──────────────────────────────────────────────
  const base = webBuildManifest(freshTree("base"), label);
  assert.deepEqual(Object.keys(base.files), Object.keys(FIXTURE).sort(), "dist 里的文件一个不落，点开头的也算");
  assert.equal(base.webHash, webHashOf(base.files));
  // 固定向量：由原型 hub/proto/web-store.mjs 的 manifestForDir 对同一份 FIXTURE 算出。Hub 的产物仓库和
  // 本机各算各的，必须落在同一个值上；改了算法这里就红。
  assert.equal(base.webHash, "3e26d03df2d025499a397590a79ce7e78bd3f0b764789c7de297ea6870e222d8", "与原型的 webHashOf 同一个算法");

  const reordered = join(root, "reordered");
  writeTree(reordered, FIXTURE, Object.keys(FIXTURE).reverse());
  for (const rel of Object.keys(FIXTURE)) utimesSync(join(reordered, rel), new Date(2001, 0, 1), new Date(2001, 0, 1));
  assert.equal(webBuildManifest(reordered, label).webHash, base.webHash, "换写入顺序、换修改时间，指纹不变");
  const copied = join(root, "copied");
  cpSync(join(root, "base"), copied, { recursive: true });
  assert.equal(webBuildManifest(copied, label).webHash, base.webHash, "拷到别处，指纹不变");
  assert.equal(webBuildManifest(copied, { version: "9.9.9", commit: "f".repeat(40) }).webHash, base.webHash,
    "版本号、提交号只是标签，不进指纹");
  assert.equal(webBuildManifest(copied, label).webHash, webBuildManifest(copied, label).webHash, "同一份算两次一样");

  // ── 改动任意一个文件，指纹就变 ──────────────────────────────────────────
  const seen = new Set([base.webHash]);
  const variant = (name: string, files: Record<string, string>, why: string) => {
    const hash = webBuildManifest(freshTree(name, files), label).webHash;
    assert.ok(!seen.has(hash), `${why}，指纹要变`);
    seen.add(hash);
  };
  Object.keys(FIXTURE).forEach((rel, index) => {
    const content = FIXTURE[rel]!;
    variant(`byte-${index}`, { ...FIXTURE, [rel]: `${content.slice(0, -1)}${content.endsWith("x") ? "y" : "x"}` }, `改了 ${rel} 的最后一个字节`);
    variant(`empty-${index}`, { ...FIXTURE, [rel]: "" }, `清空 ${rel}`);
    const { [rel]: _dropped, ...rest } = FIXTURE;
    variant(`drop-${index}`, rest, `删掉 ${rel}`);
    variant(`move-${index}`, { ...rest, [`${rel}.moved`]: content }, `把 ${rel} 改名`);
  });
  variant("extra", { ...FIXTURE, "assets/extra.js": "" }, "多一个空文件");
  // 文件内容互换：每个文件 hash 都还在，只是对应的路径变了。
  variant("swap", { ...FIXTURE, "assets/index-a1.js": FIXTURE["assets/index-b2.css"]!, "assets/index-b2.css": FIXTURE["assets/index-a1.js"]! },
    "两个文件互换内容");

  // ── 本机读构建身份 ─────────────────────────────────────────────────────
  const webRoot = join(root, "web");
  mkdirSync(webRoot);
  const read = webBuildReader(webRoot);
  const manifestFile = join(webRoot, WEB_BUILD_MANIFEST_FILE);
  const publish = (content: unknown) => {
    const partial = `${manifestFile}.tmp`;
    writeFileSync(partial, typeof content === "string" ? content : JSON.stringify(content));
    renameSync(partial, manifestFile);
  };
  assert.equal(read(), null, "还没构建：报不出");
  publish(base);
  assert.deepEqual(read(), { version: base.version, webHash: base.webHash, indexSha: base.files["index.html"] });
  const rebuilt = webBuildManifest(join(root, "byte-0"), { version: "dev+1111111", commit: null });
  publish(rebuilt);
  assert.deepEqual(read(), { version: "dev+1111111", webHash: rebuilt.webHash, indexSha: rebuilt.files["index.html"] },
    "重新构建（不重启）马上读到新的一份");
  publish("{ not json");
  assert.equal(read(), null, "读不出就不报");
  publish({ ...base, webHash: "abc" });
  assert.equal(read(), null, "指纹形状不对不报");
  publish({ ...base, version: 3 });
  assert.equal(read(), null, "版本号不是字符串不报");
  publish({ ...base, files: {} });
  assert.equal(read(), null, "记不出 index.html 的身份认不了文档，不报");
  publish(base);
  assert.equal(read()?.webHash, base.webHash);
  rmSync(manifestFile);
  assert.equal(read(), null, "构建开工删掉了上一份：报不出");

  // ── 盖进 index.html ───────────────────────────────────────────────────
  const html = FIXTURE["index.html"]!;
  const meta = (content: string) => `<meta name="${WEB_HASH_META}" content="${content}"></head>`;
  const baseBuild = { version: base.version, webHash: base.webHash, indexSha: base.files["index.html"]! };
  const rebuiltBuild = { version: rebuilt.version, webHash: rebuilt.webHash, indexSha: rebuilt.files["index.html"]! };
  assert.equal(pageWebHash(Buffer.from(html), baseBuild), base.webHash, "文档就是这份构建的：认出指纹");
  // byte-0 改的正是 index.html：磁盘上已经是新一代的身份，手里却是旧文档（读文档和读身份之间换了代）。
  assert.equal(pageWebHash(Buffer.from(html), rebuiltBuild), "", "文档和身份不是一代：认不出，不冒认成新的");
  assert.equal(pageWebHash(Buffer.from(html), null), "", "构建到一半没有身份：认不出");
  assert.ok(stampWebHash(html, base.webHash).includes(meta(base.webHash)));
  assert.ok(stampWebHash(html, "").includes(meta("")), "认不出也盖，盖空串：页面据此知道之后报出任何指纹都算换过版");
  assert.ok(stampWebHash(html, "\"><script>").includes(meta("")), "不是指纹的东西不往文档里插");

  // ── 每个接口响应头 ────────────────────────────────────────────────────
  publish(base);
  const app = new Hono();
  app.use("*", webHashHeader(read));
  app.use("/denied", async (c) => c.json({ error: "no" }, 403));
  app.get("/ok", (c) => c.json({ ok: true }));
  app.get("/raw", () => new Response("raw", { headers: { "content-type": "text/plain" } }));
  for (const path of ["/ok", "/raw", "/denied", "/missing"]) {
    assert.equal((await app.request(path)).headers.get("x-navi-web-hash"), base.webHash, `${path} 也带指纹`);
  }
  publish(rebuilt);
  assert.equal((await app.request("/ok")).headers.get("x-navi-web-hash"), rebuilt.webHash, "换了一份，头跟着换");
  rmSync(manifestFile);
  assert.equal((await app.request("/ok")).headers.get("x-navi-web-hash"), null, "报不出身份就不带头");

  // ── 真服务的 /api/health ──────────────────────────────────────────────
  // 服务读的是它自己代码根下的那份（构建过就有，没构建过就是 null）：拿同一个读法在这边读一遍对照。
  await checkLiveHealth();

  console.log("test-web-build-identity: ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}

async function checkLiveHealth(): Promise<void> {
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href;
  const serverRoot = fileURLToPath(new URL("..", import.meta.url));
  const home = join(root, "home");
  const data = join(root, "data");
  for (const dir of [home, data]) mkdirSync(dir, { recursive: true });
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
  const output: string[] = [];
  const child: ChildProcess = spawn(process.execPath, ["--import", tsx, "src/index.ts"], {
    cwd: serverRoot,
    env: {
      HOME: home, PATH: "/usr/bin:/bin", PORT: String(port), NAVI_LOCAL_ONLY: "1", NAVI_DATA_DIR: data, NAVI_DB: join(data, "navi.db"),
      // 环境是从零拼的：不关的话服务一启动就去问本机真装着的 claude。
      NAVI_TEST_NO_MODEL_PROBE: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.on("data", (d) => output.push(String(d)));
  child.stderr!.on("data", (d) => output.push(String(d)));
  try {
    const started = Date.now();
    while (!/server on/.test(output.join(""))) {
      assert.ok(child.exitCode === null, `服务没起来：\n${output.join("")}`);
      assert.ok(Date.now() - started < 60_000, `等服务超时：\n${output.join("")}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const base = `http://127.0.0.1:${port}`;
    const response = await fetch(`${base}/api/health`);
    const health = await response.json() as { instance?: Record<string, unknown> };
    const onDisk = currentWebBuild();
    assert.ok(health.instance && "version" in health.instance && "webHash" in health.instance, `health 的 instance 段带 version、webHash：${JSON.stringify(health)}`);
    assert.equal(health.instance.version, onDisk?.version ?? null, "version 与磁盘上的构建身份一致");
    assert.equal(health.instance.webHash, onDisk?.webHash ?? null, "webHash 与磁盘上的构建身份一致");
    assert.equal(response.headers.get("x-navi-web-hash"), onDisk?.webHash ?? null, "health 的响应头同样带指纹");
    if (existsSync(join(CODE_DIR, "web", "dist", "index.html"))) {
      const html = await (await fetch(`${base}/`)).text();
      const expected = pageWebHash(readFileSync(join(CODE_DIR, "web", "dist", "index.html")), onDisk);
      assert.ok(html.includes(`<meta name="${WEB_HASH_META}" content="${expected}">`), "交出的 index.html 盖着这份文档对应的指纹");
      if (onDisk) assert.equal(expected, onDisk.webHash, "完整构建出来的文档认得出");
    } else {
      console.log(`  (代码根下没有构建产物，health 报 null；${readdirSync(join(CODE_DIR, "web")).includes("dist") ? "dist 在" : "dist 不在"})`);
    }
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.exitCode !== null ? resolve(null) : child.once("exit", resolve));
    // 服务开机会问一下本机装着的 CLI，那个子进程可能比服务活得久、往临时 HOME 里落东西：等它安静再删。
    for (let quiet = 0; quiet < 4;) {
      rmSync(home, { recursive: true, force: true });
      await new Promise((resolve) => setTimeout(resolve, 500));
      quiet = existsSync(home) ? 0 : quiet + 1;
    }
  }
}
