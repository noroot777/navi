// 云端发布 Linux 服务器版和前端产物包的各步（.github/workflows/release.yml 的 build-web、build-linux 与合并发布调；
// 对应 mac、Windows 的 cloud-workflow.mjs）。一个版本这边出三样东西，按 NAVI_LINUX_PART 区分：
//
//   web     前端只构建这一次（docs/hub.md 5.1）：payload/web/{dist, build-manifest.json}。mac、Windows、Linux 三类 job
//           都装这一份进检出（install-web）再打包，publish 那一步拿发布签名私钥把它签成 navi-web-<版本>.tar.gz
//   x64     navi-<版本>-linux-x64.tar.gz 和 .sha256（bundle-server.mjs），预置最近几个已发布版本的前端产物包
//   arm64   同上，arm64
//
// 子命令：
//   validate      核对这次运行（只认 main 上的 workflow_dispatch、源码提交在 main 上、源码里的版本号就是参数里那一版、
//                 运行名对得上参数），找这次运行里有没有保存过的原始产物（重跑时沿用它，不重新构建）
//   build-web     构建前端，放进 payload/
//   install-web   把 web 那一份装进检出（逐文件核对），并给后面的步骤设 NAVI_PREBUILT_WEB=1
//   build         构建 Linux 服务器版，放进 payload/
//   restore / verify   核对 payload 和清单
//
// 构建这几步都拿不到发布 Secret；签名只在合并发布那一步做（publishBundle 的 stage），签的就是这次运行存下的那一份。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sourceVersion as macSourceVersion, readConfig } from "../../macos/scripts/release-state.mjs";
import { sourceVersion as winSourceVersion } from "../../windows/scripts/release-state.mjs";
import { linuxSignatureName, releaseTag } from "../../shared/release-assets.mjs";
import { GitHub } from "../../shared/release-github.mjs";
import { putOnRelease } from "../../shared/release-publish.mjs";
import { assertVersion, compareVersions, runName } from "../../shared/release-version.mjs";
import { buildProducts } from "../../shared/runtime-bundle.mjs";
import { serverPackageSignature, signedWebBundle, verifiedWebBuild, webBundleName } from "../../shared/web-bundle.mjs";
import { OFFICIAL_RELEASE_PUBLIC_KEY, RETIRED_RELEASE_PUBLIC_KEYS } from "../../../server/src/hub/release-key.ts";
import { ABSENT, REQUIRED_ENTRIES, bundleServer, serverPackageName, serverPackageRoot } from "./bundle-server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const PARTS = ["web", "x64", "arm64"];
/** Linux 服务器版里预置几份之前发布过的前端：加上它自己的那一份（app/web）一共最近 5 个版本（docs/hub.md 10.1）。 */
export const PRESET_PREVIOUS = 4;
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
export const recoveryName = (runId, part) => (part === "web" ? `web-release-${runId}` : `linux-release-${runId}-${part}`);
export const partDirectory = (part) => (part === "web" ? "navi-web-release" : `navi-linux-release-${part}`);
export const linuxAssets = (version, arch) => [serverPackageName(version, arch), `${serverPackageName(version, arch)}.sha256`];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: ROOT, encoding: "utf8", ...options });
  if (result.status !== 0) throw new Error(`${command} ${args[0]} 失败（${result.status ?? result.signal}）\n${result.stderr ?? ""}${result.stdout ?? ""}`);
  return result.stdout?.trim();
}

export const releaseDirectory = (env = process.env) => env.NAVI_RELEASE_DIR || join(env.RUNNER_TEMP, partDirectory(env.NAVI_LINUX_PART));

export function workflowRequest(env) {
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch", "只接受显式 workflow_dispatch");
  assert.equal(env.GITHUB_REF, "refs/heads/main", "只允许从 main 运行发布工作流");
  assert.match(env.NAVI_LINUX_SOURCE_SHA ?? "", /^[a-f0-9]{40}$/, "需要完整源码提交 SHA");
  assert.match(env.GITHUB_RUN_ID ?? "", /^\d+$/, "需要工作流运行 ID");
  assert.match(env.GITHUB_RUN_ATTEMPT ?? "", /^\d+$/, "需要工作流尝试编号");
  assert.ok(["true", "false"].includes(env.NAVI_LINUX_PUBLISH), "publish 只能是 true 或 false");
  assert.ok(PARTS.includes(env.NAVI_LINUX_PART), `NAVI_LINUX_PART 只能是 ${PARTS.join(" / ")}`);
  return { version: assertVersion(env.NAVI_LINUX_VERSION), source: env.NAVI_LINUX_SOURCE_SHA, part: env.NAVI_LINUX_PART, runId: env.GITHUB_RUN_ID, publish: env.NAVI_LINUX_PUBLISH === "true" };
}

export async function prepareWorkflow({ env = process.env, root = ROOT, github } = {}) {
  const request = workflowRequest(env);
  const config = readConfig(join(root, "desktop/macos/release.json"));
  assert.equal(env.GITHUB_REPOSITORY, config.releaseRepo, "工作流仓库与发版配置不同");
  assert.equal(run("git", ["merge-base", "--is-ancestor", request.source, "origin/main"], { cwd: root }), "");
  // 这一版的版本号写在 mac 和 Windows 的源码里（两边同一个），Linux 和前端照它。
  assert.equal(macSourceVersion(run("git", ["show", `${request.source}:desktop/macos/build.sh`], { cwd: root })), request.version, "源码里的版本与发布参数不同");
  assert.equal(winSourceVersion(run("git", ["show", `${request.source}:desktop/windows/shell/tauri.conf.json`], { cwd: root })), request.version, "源码里的版本与发布参数不同");
  github ??= new GitHub(env.GH_TOKEN);
  const base = `/repos/${config.releaseRepo}/actions/runs/${request.runId}`;
  const metadata = (await github.call("GET", base)).json;
  assert.equal(metadata.event, "workflow_dispatch");
  assert.equal(metadata.head_branch, "main");
  assert.equal(metadata.display_title, runName(request.version, request.source, request.publish), "工作流名称与发布参数不符");
  const artifacts = (await github.call("GET", `${base}/artifacts?per_page=100`)).json.artifacts ?? [];
  const artifact = artifacts.find((entry) => entry.name === recoveryName(request.runId, request.part));
  if (artifact?.expired) throw new Error("原始恢复产物已经过期，停止发布；请发一个新版本，不能同号覆盖或重封旧包。");
  if (!artifact && Number(env.GITHUB_RUN_ATTEMPT) > 1 && await github.findRelease(config.releaseRepo, releaseTag(request.version))) {
    throw new Error("已存在这一版的 Release，但没有原始恢复产物；停止重封，改发新版本。");
  }
  const directory = releaseDirectory(env);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "request.json"), `${JSON.stringify(request, null, 2)}\n`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `restore=${artifact ? "true" : "false"}\nartifact_id=${artifact?.id ?? ""}\n`);
  return request;
}

/** `expected` 里给了哪几项就核哪几项（别的平台的 job 装前端时不知道这边的 publish 参数）。 */
function readManifest(directory, expected) {
  const manifest = JSON.parse(readFileSync(join(directory, "payload", "manifest.json"), "utf8"));
  for (const field of ["version", "source", "part", "runId", "publish"]) {
    if (field in expected) assert.equal(manifest[field], expected[field], `恢复产物 ${field} 不符`);
  }
  assert.match(manifest.webHash ?? "", /^[a-f0-9]{64}$/, "恢复清单里没有前端指纹");
  return manifest;
}

// ── web ─────────────────────────────────────────────────────────────────────

export function verifyWeb(directory, expected) {
  const manifest = readManifest(directory, expected);
  const web = join(directory, "payload", "web");
  const build = verifiedWebBuild(web, { version: expected.version });
  assert.equal(build.webHash, manifest.webHash, "前端和恢复清单记的指纹不同");
  assert.equal(build.commit, expected.source, "前端不是从这次的源码提交构建的");
  return { manifest, web };
}

export function buildWeb(directory, request, { root = ROOT, build = true } = {}) {
  assert.equal(request.part, "web");
  assert.equal(run("git", ["rev-parse", "HEAD"], { cwd: root }), request.source, "未检出要求的源码提交");
  if (build) {
    // 从干净的检出构建：web/dist 构建时不清空（留着旧分块），所以只有干净检出构建出来的才可复现。
    assert.ok(!existsSync(join(root, "web/dist")), "检出里已经有 web/dist：发布只用干净检出构建的前端");
    const env = { ...process.env, NAVI_RELEASE_VERSION: request.version };
    for (const workspace of ["shared", "web"]) run("npm", ["-w", workspace, "run", "build"], { cwd: root, stdio: "inherit", env });
  }
  const payload = join(directory, "payload");
  if (existsSync(payload)) throw new Error("恢复产物目录已存在，不能覆盖后重新封包");
  mkdirSync(join(payload, "web"), { recursive: true });
  cpSync(join(root, "web/dist"), join(payload, "web/dist"), { recursive: true });
  copyFileSync(join(root, "web/build-manifest.json"), join(payload, "web/build-manifest.json"));
  const { webHash } = verifiedWebBuild(join(payload, "web"), { version: request.version });
  writeFileSync(join(payload, "manifest.json"), `${JSON.stringify({ ...request, webHash }, null, 2)}\n`);
  return verifyWeb(directory, request).manifest;
}

/**
 * 把 build-web 那一份装进这个 job 的检出（mac、Windows、Linux 都调）：之后的构建只构建 shared、server、mcp
 * （runtime-bundle.mjs 的 buildProducts）。认的是这次运行、这个版本、这个 job 检出的提交。
 */
export function installWeb(directory, { root = ROOT, env = process.env } = {}) {
  const expected = { part: "web", version: assertVersion(env.NAVI_RELEASE_VERSION), source: run("git", ["rev-parse", "HEAD"], { cwd: root }), runId: env.GITHUB_RUN_ID };
  const { manifest, web } = verifyWeb(directory, expected);
  rmSync(join(root, "web/dist"), { recursive: true, force: true });
  cpSync(join(web, "dist"), join(root, "web/dist"), { recursive: true });
  copyFileSync(join(web, "build-manifest.json"), join(root, "web/build-manifest.json"));
  verifiedWebBuild(join(root, "web"), { version: expected.version });
  if (env.GITHUB_ENV) appendFileSync(env.GITHUB_ENV, "NAVI_PREBUILT_WEB=1\n");
  console.log(`✓ 前端 ${manifest.version}（${manifest.webHash.slice(0, 12)}）装进了检出，这个 job 不再构建前端`);
  return manifest;
}

// ── Linux 服务器版 ──────────────────────────────────────────────────────────

/**
 * 预置哪几份历史前端：比这一版旧的正式版里，按版本号从新到旧，取当前这一代钥匙签的最近 keep 份。从 Release 下回来，
 * 用这次构建出来的 server 的导入代码验签、逐文件核对（和 Hub 启动时收预置包是同一段代码）。
 *
 * 「发布过」不等于「属于这一代信任」：换过钥以后，换钥之前发的包 Hub 已经不认了（release-key.ts），预置进去也只会
 * 在启动时被拒收。所以碰到退役钥匙签的那一份就是到了换钥那条线 —— 它和更旧的一律不预置，换钥后头几版预置得少
 * 是应有之义。哪一代都验不过、或者内容和自己的 manifest 对不上的，不是换钥能解释的，照旧停下。
 */
export async function previousWebBuilds({ version, repo, github, dir, root = ROOT, keep = PRESET_PREVIOUS, fetchImpl = fetch, check }) {
  check ??= await importedBundleCheck(root);
  const found = [];
  for (let page = 1; ; page++) {
    const list = (await github.call("GET", `/repos/${repo}/releases?per_page=100&page=${page}`)).json ?? [];
    for (const release of list) {
      const v = /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name ?? "")?.[1];
      const asset = v && (release.assets ?? []).find((entry) => entry.name === webBundleName(v));
      if (!release.draft && !release.prerelease && asset && compareVersions(v, version) < 0) found.push({ version: v, asset });
    }
    if (list.length < 100) break;
  }
  found.sort((a, b) => compareVersions(b.version, a.version));
  mkdirSync(dir, { recursive: true });
  const kept = [];
  for (const { version: v, asset } of found.slice(0, keep)) {
    const response = await fetchImpl(asset.browser_download_url, { redirect: "follow" });
    if (!response.ok) throw new Error(`下载 ${asset.name} → HTTP ${response.status}`);
    const gz = Buffer.from(await response.arrayBuffer());
    const { generation, manifest } = check(gz);
    if (manifest.version !== v) throw new Error(`${asset.name} 里写的版本是 ${manifest.version}`);
    if (generation === "retired") {
      console.log(`· ${asset.name} 是退役钥匙签的：从 ${v} 往前都在换钥之前，不预置`);
      break;
    }
    assert.equal(generation, "current");
    writeFileSync(join(dir, asset.name), gz);
    kept.push(asset.name);
  }
  console.log(kept.length ? `✓ 预置之前发布过的前端：${kept.join("、")}` : "· 之前发布过的版本里还没有这一代钥匙签的前端产物包，不预置");
  return kept;
}

/**
 * 一份历史前端属于哪一代钥匙：current = 编进这次 Hub 的公钥签的（Hub 收得下）；retired = 退役清单里某一把签的。
 * 两种都要逐文件核对过 manifest。哪一代都不是、没签名、内容被改过：抛错。verify 函数从 server 的 hub/web-bundle 来。
 */
export function presetGeneration(gz, { readWebBundle, verifyRelease, verifyWebBundle, current = OFFICIAL_RELEASE_PUBLIC_KEY, retired = RETIRED_RELEASE_PUBLIC_KEYS }) {
  assert.ok(!retired.includes(current), "当前发布公钥也写在退役清单里");
  const bundle = readWebBundle(gz);
  if (!bundle.signature) throw new Error("没有发布签名");
  const releasePublicKey = [current, ...retired].find((key) => verifyRelease(key, bundle.manifestJson, bundle.signature));
  if (!releasePublicKey) throw new Error("发布签名验不过：当前和退役的钥匙都签不出它，这个包不是官方发布的，或者被改过（刚换过钥的话，旧公钥要挪进 release-key.ts 的 RETIRED_RELEASE_PUBLIC_KEYS）");
  verifyWebBundle(bundle, { releasePublicKey, allowUnsigned: false });
  return { generation: releasePublicKey === current ? "current" : "retired", manifest: bundle.manifest };
}

/** 这次构建出来的 server 收预置包的那一段（Hub 启动时导入用的就是它）。 */
async function importedBundleCheck(root) {
  const verify = await import(pathToFileURL(join(root, "server/dist/hub/web-bundle.js")).href);
  return (gz) => presetGeneration(gz, verify);
}

export function verifyLinux(directory, expected) {
  const manifest = readManifest(directory, expected);
  const [name, sums] = linuxAssets(expected.version, expected.part);
  const file = join(directory, "payload", name);
  assert.ok(existsSync(file), `恢复产物里没有 ${name}`);
  assert.equal(statSync(file).size, manifest.size, "包的大小与恢复清单不符");
  assert.equal(sha256(file), manifest.sha256, "包与保存的原包不同");
  assert.equal(readFileSync(join(directory, "payload", sums), "utf8"), `${manifest.sha256}  ${name}\n`, `${sums} 与包不符`);
  const top = serverPackageRoot(expected.version);
  const listed = new Set(run("tar", ["-tzf", file], { maxBuffer: 256 * 1024 * 1024 }).split("\n").map((line) => line.replace(/\/$/, "")));
  for (const rel of REQUIRED_ENTRIES) assert.ok(listed.has(`${top}/${rel}`), `包里没有 ${top}/${rel}`);
  for (const rel of ABSENT) assert.ok(![...listed].some((entry) => entry === `${top}/${rel}` || entry.startsWith(`${top}/${rel}/`)), `包里不该有 ${rel}`);
  const web = JSON.parse(run("tar", ["-xzOf", file, `${top}/app/web/build-manifest.json`]));
  assert.equal(web.webHash, manifest.webHash, "包里的前端和恢复清单记的指纹不同");
  return { manifest, file, files: [file, join(directory, "payload", sums)] };
}

export async function buildLinux(directory, request, { root = ROOT, build = true, env = process.env, github = new GitHub(env.GH_TOKEN) } = {}) {
  assert.ok(request.part === "x64" || request.part === "arm64");
  assert.equal(run("git", ["rev-parse", "HEAD"], { cwd: root }), request.source, "未检出要求的源码提交");
  assert.equal(env.NAVI_PREBUILT_WEB, "1", "先 install-web：Linux 服务器版里的前端必须是 build-web 那一份");
  await buildProducts({ skip: !build });
  const presets = join(directory, "previous-web");
  await previousWebBuilds({ version: request.version, repo: readConfig(join(root, "desktop/macos/release.json")).releaseRepo, github, dir: presets, root });
  const out = join(directory, "out");
  const bundle = await bundleServer({ version: request.version, arch: request.part, out, webBuilds: presets, skipBuild: true });
  const payload = join(directory, "payload");
  if (existsSync(payload)) throw new Error("恢复产物目录已存在，不能覆盖后重新封包");
  mkdirSync(payload, { recursive: true });
  for (const name of linuxAssets(request.version, request.part)) copyFileSync(join(out, name), join(payload, name));
  const { webHash } = JSON.parse(readFileSync(join(bundle.root, "app/web/build-manifest.json"), "utf8"));
  const manifest = { ...request, webHash, size: statSync(join(payload, bundle.name)).size, sha256: bundle.sha256, presets: bundle.presets };
  writeFileSync(join(payload, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  rmSync(out, { recursive: true, force: true });
  return verifyLinux(directory, request).manifest;
}

export const verifyBundle = (directory, request) => (request.part === "web" ? verifyWeb(directory, request) : verifyLinux(directory, request));

// ── 合并发布（release-together.mjs 的 stage / finish）────────────────────────

/**
 * 把这一份放进这一版的 Release。前端的包、Linux 服务器版的 `.sig` 都在这一步才签：私钥只在发布那一步的 `signingKey` 里，签出来的写进
 * 0600 的临时目录、传完即删；ed25519 签名是确定的，重跑签出来一字不差，草稿里已有的那份照样核对得上。
 */
export async function publishBundle(directory, request, { env = process.env, mode, signingKey, root = ROOT, github = new GitHub(env.GH_TOKEN), releasePublicKey = OFFICIAL_RELEASE_PUBLIC_KEY } = {}) {
  assert.equal(request.publish, true, "演练不执行公开发布");
  assert.ok(mode === "stage" || mode === "finish", "只经合并发布放进 Release（stage / finish）");
  const repo = readConfig(join(root, "desktop/macos/release.json")).releaseRepo;
  const put = (file) => putOnRelease(github, { releaseRepo: repo }, { tag: releaseTag(request.version), commit: request.source, file, length: statSync(file).size, mode });
  const linux = request.part === "web" ? null : verifyLinux(directory, request);
  const web = linux ? null : verifyWeb(directory, request).web;
  if (!signingKey?.trim()) throw new Error("缺少 NAVI_WEB_RELEASE_SIGNING_KEY Secret（前端产物包和 Linux 服务器版的发布签名私钥，见 docs/hub-deploy.md「发布签名密钥」）");
  const key = { privateKeyPem: signingKey.trim(), expectedPublicKey: releasePublicKey };
  const scratch = join(env.RUNNER_TEMP ?? directory, "navi-web-signing");
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  try {
    const name = linux ? linuxSignatureName(request.version, request.part) : webBundleName(request.version);
    const signed = linux
      ? serverPackageSignature({ name: serverPackageName(request.version, request.part), sha256: linux.manifest.sha256, ...key })
      : signedWebBundle({ web, version: request.version, ...key }).bundle;
    const file = join(scratch, name);
    writeFileSync(file, signed, { mode: 0o600 });
    for (const each of [...(linux?.files ?? []), file]) await put(each);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const command = process.argv[2];
  if (command === "validate") return prepareWorkflow();
  if (command === "install-web") return installWeb(join(process.env.RUNNER_TEMP, partDirectory("web")));
  const directory = releaseDirectory();
  const request = JSON.parse(readFileSync(join(directory, "request.json"), "utf8"));
  if (command === "build-web") return buildWeb(directory, request);
  if (command === "build") return buildLinux(directory, request);
  if (command === "restore" || command === "verify") return verifyBundle(directory, request);
  throw new Error("需要 validate / build-web / install-web / build / restore / verify 子命令");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(() => {}, (error) => { console.error(`✕ ${error.message}`); process.exitCode = 1; });
}
