// Linux 服务器版与前端产物包的发布（desktop/linux/、desktop/shared/web-bundle.mjs、release.yml 的 build-web / build-linux）：
//   · bin/navi：数据目录缺省 /var/lib/navi（显式给的照用）、自带的 libatomic 经 LD_LIBRARY_PATH 交给 node、经软链起也认真实安装目录
//   · 打包的辅助：.deb 外壳（ar）取成员、系统 tar 的属主记成 root、生产依赖里有原生模块就停；容器冒烟脚本只认包名、语法过得去
//   · 云端：只认 main 上的 workflow_dispatch、源码里的版本号；重跑沿用原包，无原包重封拒；前端只构建一次、装进别的 job 前
//     逐文件核对（被改过、版本号不对、不是这次提交构建的都拒），装好设 NAVI_PREBUILT_WEB=1；buildProducts 认这个开关
//   · Linux 包：大小、sha256、.sha256 文件、必有的文件、不许有的 node-pty、包里前端的指纹都核对
//   · 预置之前发布的前端：只取比这一版旧的最近几个正式版，每份都过 Hub 的验签
//   · 发布：前端在 stage 才签，私钥不对、没给都停，签好的临时文件用完即删，重跑签出来一字不差；Linux 两个文件一起进草稿
//   · 合并发布前核对各平台装的是同一份前端
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ABSENT, REQUIRED_ENTRIES, arMember, nativeModules, serverPackageName, tarArgs } from "../desktop/linux/scripts/bundle-server.mjs";
import {
  buildWeb, installWeb, linuxAssets, prepareWorkflow, previousWebBuilds, publishBundle, recoveryName, verifyLinux, verifyWeb, workflowRequest,
} from "../desktop/linux/scripts/cloud-workflow.mjs";
import { smokeScript } from "../desktop/linux/scripts/smoke-server.mjs";
import { releaseAssets } from "../desktop/shared/release-assets.mjs";
import { assertSameWeb } from "../desktop/shared/release-together.mjs";
import { runName } from "../desktop/shared/release-version.mjs";
import { releasePublicKeyOf, verifiedWebBuild } from "../desktop/shared/web-bundle.mjs";
import { serverPackageCanonical } from "../shared/src/hub.ts";
import { webBuildManifest } from "../shared/src/web-build.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), "navi-linux-release-"));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: cleanEnv });
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
}

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** 一个最小的「仓库」：版本号写在 mac 的 build.sh 和 Windows 的 tauri.conf.json 里，装包仓库是 o/app。 */
function repo(name, version = "0.4.0") {
  const dir = join(temporary, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "release test");
  git(dir, "config", "user.email", "release@example.invalid");
  git(dir, "config", "core.hooksPath", "/dev/null");
  write(join(dir, "desktop/macos/build.sh"), `#!/bin/bash\nVERSION="${version}"\n`);
  write(join(dir, "desktop/macos/release.json"), JSON.stringify({ releaseRepo: "o/app", feedRepo: "o/feed", tagPrefix: "v" }));
  write(join(dir, "desktop/windows/shell/tauri.conf.json"), JSON.stringify({ version }));
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/** 一份构建好的前端：dist 加身份文件（和 web/vite/build-manifest.ts 写的同一个形状）。 */
function webBuild(web, { version, commit, extra = {} }) {
  write(join(web, "dist/index.html"), "<!doctype html><title>navi</title>");
  write(join(web, "dist/assets/main-abc.js"), "console.log('navi')");
  for (const [rel, text] of Object.entries(extra)) write(join(web, "dist", rel), text);
  const manifest = webBuildManifest(join(web, "dist"), { version, commit });
  write(join(web, "build-manifest.json"), JSON.stringify(manifest));
  return manifest;
}

/** 只认 putOnRelease 用到的那几样的假 GitHub。 */
function fakeGithub(commit) {
  const state = { releases: [{ id: 1, tag_name: "v0.4.0", draft: true, assets: [] }], tags: {}, uploads: [] };
  return {
    state,
    async commitSha() { return commit; },
    async tagCommit(repo, tag) { return state.tags[tag] ?? null; },
    async findRelease(repo, tag) { return structuredClone(state.releases.find((release) => release.tag_name === tag) ?? null); },
    async uploadAsset(release, file) {
      const stored = state.releases.find((entry) => entry.id === release.id);
      const asset = { name: basename(file), size: statSync(file).size, bytes: readFileSync(file), browser_download_url: `https://dl/${basename(file)}` };
      stored.assets.push(asset);
      state.uploads.push(asset.name);
      return asset;
    },
    async downloadAsset(asset) { return asset.bytes; },
  };
}

try {
  // ── bin/navi ──────────────────────────────────────────────────────────
  {
    const install = join(temporary, "opt", "navi-0.4.0");
    mkdirSync(join(install, "bin"), { recursive: true });
    mkdirSync(join(install, "runtime", "lib"), { recursive: true });
    cpSync(join(REPO, "desktop/linux/bin/navi"), join(install, "bin", "navi"));
    // 假的 node：报出它看到的数据目录、库路径、自己在哪和参数。
    write(join(install, "runtime", "node"), '#!/bin/sh\nprintf "%s\\n%s\\n%s\\n%s\\n" "$NAVI_DATA_DIR" "$LD_LIBRARY_PATH" "$0" "$*"\n');
    chmodSync(join(install, "runtime", "node"), 0o755);
    symlinkSync(install, join(temporary, "opt", "navi"));
    mkdirSync(join(temporary, "usr-local-bin"));
    symlinkSync(join(temporary, "opt", "navi", "bin", "navi"), join(temporary, "usr-local-bin", "navi"));
    const real = spawnSync("realpath", [install], { encoding: "utf8" }).stdout.trim() || install;
    const launch = (entry, env = {}) => {
      const result = spawnSync(entry, ["hub", "users"], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim().split("\n");
    };
    for (const entry of [join(install, "bin", "navi"), join(temporary, "opt", "navi", "bin", "navi"), join(temporary, "usr-local-bin", "navi")]) {
      const [dataDir, libraryPath, node, args] = launch(entry);
      assert.equal(dataDir, "/var/lib/navi", "不带 NAVI_DATA_DIR 时就是服务那份数据目录");
      assert.equal(libraryPath, `${real}/runtime/lib`, "自带的 libatomic 交给 node");
      assert.equal(node, `${real}/runtime/node`, `经软链（${entry}）起也用真实安装目录里的 node`);
      assert.equal(args, `${real}/app/server/dist/cli.js hub users`);
    }
    const [dataDir, libraryPath] = launch(join(install, "bin", "navi"), { NAVI_DATA_DIR: "/srv/navi", LD_LIBRARY_PATH: "/x" });
    assert.equal(dataDir, "/srv/navi", "显式给的数据目录照用");
    assert.equal(libraryPath, `${real}/runtime/lib:/x`, "原有的库路径接在后面");
    console.log("✓ bin/navi：数据目录缺省 /var/lib/navi、显式的照用；libatomic 经 LD_LIBRARY_PATH 交给 node；经 /opt/navi 或 /usr/local/bin 的软链起也用真实安装目录");
  }

  // ── 打包辅助、冒烟脚本 ──────────────────────────────────────────────────
  {
    const member = (name, data) => {
      const head = Buffer.alloc(60, " ");
      head.write(`${name}/`, 0);
      head.write(String(data.length), 48);
      head.write("`\n", 58);
      return Buffer.concat([head, data, data.length % 2 ? Buffer.from("\n") : Buffer.alloc(0)]);
    };
    const deb = Buffer.concat([Buffer.from("!<arch>\n"), member("debian-binary", Buffer.from("2.0\n")), member("control.tar.xz", Buffer.from("abc")), member("data.tar.xz", Buffer.from("payload"))]);
    assert.equal(arMember(deb, "data.tar.xz").toString(), "payload", "奇数长度的成员后面那个补位字节也跳得过去");
    assert.throws(() => arMember(deb, "nope"), /没有 nope/);
    assert.throws(() => arMember(Buffer.from("PK\u0003\u0004"), "data.tar.xz"), /不是 ar 归档/);
    assert.ok(tarArgs("gnu", "a.tgz", "/o", "navi-1").join(" ").includes("--owner=0 --group=0 --numeric-owner"));
    assert.ok(tarArgs("bsd", "a.tgz", "/o", "navi-1").join(" ").includes("--uid 0 --gid 0 --no-mac-metadata"));
    const modules = join(temporary, "node_modules");
    write(join(modules, "hono/index.js"), "");
    assert.deepEqual(nativeModules(modules), []);
    write(join(modules, "something/build/Release/x.node"), "");
    assert.deepEqual(nativeModules(modules).map((path) => basename(path)), ["x.node"], "有原生模块就查得出来");
    assert.ok(REQUIRED_ENTRIES.includes("runtime/lib/libatomic.so.1") && ABSENT.includes("app/node_modules/node-pty"));

    assert.throws(() => smokeScript("navi-0.4.0-darwin-arm64.tar.gz"), /不是 Linux 服务器版的包名/);
    const script = smokeScript(serverPackageName("0.4.0", "x64"));
    const syntax = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
    assert.equal(syntax.status, 0, syntax.stderr);
    for (const step of ["hub init --admin admin --public-url", "--workplace server", "/api/hub/health", "/api/health", "list-web", "sha256sum -c"]) assert.ok(script.includes(step), `冒烟要走 ${step}`);
    assert.deepEqual(releaseAssets("0.4.0").slice(3), [
      "navi-0.4.0-linux-x64.tar.gz", "navi-0.4.0-linux-x64.tar.gz.sha256", "navi-0.4.0-linux-arm64.tar.gz", "navi-0.4.0-linux-arm64.tar.gz.sha256", "navi-web-0.4.0.tar.gz",
      "navi-0.4.0-linux-x64.tar.gz.sig", "navi-0.4.0-linux-arm64.tar.gz.sig",
    ], "包名不带 hub：两种多人用法都用这一个");
    console.log("✓ 打包辅助：.deb 里取 data.tar.xz、tar 属主记成 root、原生模块查得出来；冒烟脚本只认包名、语法通过、两种 init 都走；Release 文件名");
  }

  // ── buildProducts 认 NAVI_PREBUILT_WEB ─────────────────────────────────
  {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", 'await (await import("./desktop/shared/runtime-bundle.mjs")).buildProducts({ skip: true });'], {
      cwd: REPO, encoding: "utf8", env: { ...cleanEnv, NAVI_PREBUILT_WEB: "1", NAVI_RELEASE_VERSION: "999.0.0" },
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /NAVI_PREBUILT_WEB=1，但检出里的前端不能用/, "装进来的前端不是这一版（或者根本没装）就不打包");
    console.log("✓ buildProducts：NAVI_PREBUILT_WEB=1 时先核对装进来的前端，不对就停");
  }

  // ── 请求与运行核对 ────────────────────────────────────────────────────
  const root = repo("workflow");
  const source = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/remotes/origin/main", source);
  const runner = join(temporary, "runner");
  const env = (extra = {}) => ({
    GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main", GITHUB_REPOSITORY: "o/app", GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "1",
    NAVI_LINUX_VERSION: "0.4.0", NAVI_LINUX_SOURCE_SHA: source, NAVI_LINUX_PUBLISH: "true", NAVI_LINUX_PART: "x64", RUNNER_TEMP: runner, ...extra,
  });
  {
    assert.throws(() => workflowRequest(env({ GITHUB_EVENT_NAME: "push" })), /workflow_dispatch/);
    assert.throws(() => workflowRequest(env({ GITHUB_REF: "refs/heads/dev" })), /main/);
    assert.throws(() => workflowRequest(env({ NAVI_LINUX_SOURCE_SHA: "abc" })), /完整/);
    assert.throws(() => workflowRequest(env({ NAVI_LINUX_PART: "riscv" })), /NAVI_LINUX_PART/);
    const github = (state) => ({
      async call(method, url) {
        if (url === "/repos/o/app/actions/runs/77") return { json: { event: "workflow_dispatch", head_branch: "main", display_title: state.title ?? runName("0.4.0", source, true) } };
        if (url.startsWith("/repos/o/app/actions/runs/77/artifacts")) return { json: { artifacts: state.artifacts ?? [] } };
        throw new Error(`没料到的请求 ${method} ${url}`);
      },
      async findRelease(repo, tag) { return (state.releases ?? []).find((release) => release.tag_name === tag) ?? null; },
    });
    const output = join(temporary, "github-output");
    writeFileSync(output, "");
    assert.deepEqual(await prepareWorkflow({ env: env({ GITHUB_OUTPUT: output }), root, github: github({}) }), { version: "0.4.0", source, part: "x64", runId: "77", publish: true });
    assert.equal(readFileSync(output, "utf8"), "restore=false\nartifact_id=\n");
    assert.ok(existsSync(join(runner, "navi-linux-release-x64", "request.json")), "每份各自一个目录");
    for (const [part, name] of [["x64", "linux-release-77-x64"], ["arm64", "linux-release-77-arm64"], ["web", "web-release-77"]]) assert.equal(recoveryName("77", part), name);
    writeFileSync(output, "");
    await prepareWorkflow({ env: env({ GITHUB_OUTPUT: output, NAVI_LINUX_PART: "web" }), root, github: github({ artifacts: [{ name: "web-release-77", id: 5, expired: false }] }) });
    assert.equal(readFileSync(output, "utf8"), "restore=true\nartifact_id=5\n", "重跑沿用这次运行保存的原包");
    await assert.rejects(prepareWorkflow({ env: env(), root, github: github({ artifacts: [{ name: "linux-release-77-x64", id: 6, expired: true }] }) }), /过期/);
    await assert.rejects(prepareWorkflow({ env: env({ GITHUB_RUN_ATTEMPT: "2" }), root, github: github({ releases: [{ tag_name: "v0.4.0" }] }) }), /停止重封/);
    await assert.rejects(prepareWorkflow({ env: env({ NAVI_LINUX_VERSION: "0.5.0" }), root, github: github({ title: runName("0.5.0", source, true) }) }), /源码里的版本/);
    await assert.rejects(prepareWorkflow({ env: env(), root, github: github({ title: "release 0.4.0 x build" }) }), /工作流名称/);
    await assert.rejects(prepareWorkflow({ env: env({ GITHUB_REPOSITORY: "o/fork" }), root, github: github({}) }), /工作流仓库/);
    console.log("✓ 只认 main 上的 workflow_dispatch；版本号照 mac、Windows 源码里那一份；重跑沿用原包，过期、无原包重封都拒");
  }

  // ── 前端只构建一次：build-web 存原包，别的 job 装进检出 ──────────────────
  const webRequest = { version: "0.4.0", source, part: "web", runId: "77", publish: true };
  const webDir = join(runner, "navi-web-release");
  {
    const built = webBuild(join(root, "web"), { version: "0.4.0", commit: source });
    const manifest = buildWeb(webDir, webRequest, { root, build: false });
    assert.equal(manifest.webHash, built.webHash);
    assert.throws(() => buildWeb(webDir, webRequest, { root, build: false }), /不能覆盖/);
    assert.equal(verifyWeb(webDir, webRequest).manifest.webHash, built.webHash);
    assert.throws(() => verifyWeb(webDir, { ...webRequest, runId: "78" }), /runId/);
    assert.throws(() => buildWeb(join(temporary, "web-again"), webRequest, { root }), /已经有 web\/dist/, "发布只用干净检出构建的前端");

    // 装进另一个 job 的检出（同一个提交）
    const other = join(temporary, "other-checkout");
    git(temporary, "clone", "-q", root, other);
    write(join(other, "web/dist/assets/stale-old.js"), "旧分块");
    const envFile = join(temporary, "github-env");
    writeFileSync(envFile, "");
    installWeb(webDir, { root: other, env: { NAVI_RELEASE_VERSION: "0.4.0", GITHUB_RUN_ID: "77", GITHUB_ENV: envFile } });
    assert.equal(verifiedWebBuild(join(other, "web"), { version: "0.4.0" }).webHash, built.webHash, "装进去的就是那一份");
    assert.ok(!existsSync(join(other, "web/dist/assets/stale-old.js")), "检出里原来的 dist 整个换掉，不夹带旧文件");
    assert.equal(readFileSync(envFile, "utf8"), "NAVI_PREBUILT_WEB=1\n", "之后的构建步骤不再构建前端");
    assert.throws(() => installWeb(webDir, { root: other, env: { NAVI_RELEASE_VERSION: "0.4.1", GITHUB_RUN_ID: "77" } }), /version/);
    assert.throws(() => installWeb(webDir, { root: other, env: { NAVI_RELEASE_VERSION: "0.4.0", GITHUB_RUN_ID: "99" } }), /runId/);
    write(join(other, "next.txt"), "x");
    git(other, "add", ".");
    git(other, "commit", "-qm", "next");
    assert.throws(() => installWeb(webDir, { root: other, env: { NAVI_RELEASE_VERSION: "0.4.0", GITHUB_RUN_ID: "77" } }), /source/, "别的提交的 job 不收这一份");

    // 被改过、版本不对、不是这次提交构建的
    const tampered = join(temporary, "tampered");
    cpSync(webDir, tampered, { recursive: true });
    write(join(tampered, "payload/web/dist/assets/main-abc.js"), "evil()");
    assert.throws(() => verifyWeb(tampered, webRequest), /对不上/);
    const foreign = join(temporary, "foreign");
    mkdirSync(join(foreign, "payload"), { recursive: true });
    const other2 = webBuild(join(foreign, "payload/web"), { version: "0.4.0", commit: "f".repeat(40) });
    write(join(foreign, "payload/manifest.json"), JSON.stringify({ ...webRequest, webHash: other2.webHash }));
    assert.throws(() => verifyWeb(foreign, webRequest), /不是从这次的源码提交构建的/);
    console.log("✓ 前端只构建一次：存原包、重封拒；装进别的 job 前逐文件核对，整个换掉 dist、设 NAVI_PREBUILT_WEB=1；版本、运行号、提交对不上或被改过都拒");
  }

  // ── Linux 包核对 ──────────────────────────────────────────────────────
  const linuxRequest = { version: "0.4.0", source, part: "arm64", runId: "77", publish: true };
  const linuxDir = join(runner, "navi-linux-release-arm64");
  const webHash = verifyWeb(webDir, webRequest).manifest.webHash;
  const makePackage = (directory, { extra } = {}) => {
    const stage = join(temporary, `stage-${basename(directory)}`);
    const top = join(stage, "navi-0.4.0");
    for (const rel of REQUIRED_ENTRIES) write(join(top, rel), rel === "app/web/build-manifest.json" ? JSON.stringify({ webHash }) : rel);
    if (extra) write(join(top, extra), "x");
    const [name, sums] = linuxAssets("0.4.0", "arm64");
    mkdirSync(join(directory, "payload"), { recursive: true });
    const file = join(directory, "payload", name);
    assert.equal(spawnSync("tar", ["-czf", file, "-C", stage, "navi-0.4.0"], { env: { ...process.env, COPYFILE_DISABLE: "1" } }).status, 0);
    const digest = sha256(readFileSync(file));
    writeFileSync(join(directory, "payload", sums), `${digest}  ${name}\n`);
    writeFileSync(join(directory, "payload", "manifest.json"), JSON.stringify({ ...linuxRequest, webHash, size: statSync(file).size, sha256: digest }));
    return file;
  };
  {
    const file = makePackage(linuxDir);
    assert.equal(verifyLinux(linuxDir, linuxRequest).manifest.webHash, webHash);
    const broken = join(temporary, "broken-linux");
    makePackage(broken, { extra: "app/node_modules/node-pty/package.json" });
    assert.throws(() => verifyLinux(broken, linuxRequest), /不该有 app\/node_modules\/node-pty/);
    writeFileSync(join(broken, "payload", `${basename(file)}.sha256`), `${"0".repeat(64)}  ${basename(file)}\n`);
    assert.throws(() => verifyLinux(broken, linuxRequest), /\.sha256 与包不符/);
    writeFileSync(join(broken, "payload", basename(file)), "changed");
    assert.throws(() => verifyLinux(broken, linuxRequest), /大小|原包不同/);
    console.log("✓ Linux 包：大小、sha256、.sha256 文件、必有的文件、包里前端的指纹都核对；带了 node-pty 就拒");
  }

  // ── 预置之前发布的前端 ────────────────────────────────────────────────
  {
    const releases = [
      { tag_name: "v0.4.0", assets: [{ name: "navi-web-0.4.0.tar.gz" }] },
      { tag_name: "v0.3.9", assets: [{ name: "navi-web-0.3.9.tar.gz" }] },
      { tag_name: "v0.3.8", draft: true, assets: [{ name: "navi-web-0.3.8.tar.gz" }] },
      { tag_name: "v0.3.7", assets: [{ name: "Navi-0.3.7.dmg" }] },
      { tag_name: "v0.3.6", assets: [{ name: "navi-web-0.3.6.tar.gz" }] },
      { tag_name: "v0.3.10", assets: [{ name: "navi-web-0.3.10.tar.gz" }] },
      { tag_name: "navi-mac-v0.2.0", assets: [{ name: "navi-web-0.2.0.tar.gz" }] },
    ].map((release) => ({ ...release, assets: release.assets.map((asset) => ({ ...asset, browser_download_url: `https://dl/${asset.name}` })) }));
    const github = { async call() { return { json: releases }; } };
    const fetchImpl = async (url) => ({ ok: true, async arrayBuffer() { return Buffer.from(url.replace("https://dl/", "")); } });
    const versionOf = (gz) => /navi-web-(.+)\.tar\.gz/.exec(gz.toString())[1];
    const check = (gz) => ({ generation: "current", manifest: { version: versionOf(gz) } });
    const dir = join(temporary, "presets");
    const kept = await previousWebBuilds({ version: "0.4.0", repo: "o/app", github, dir, keep: 2, fetchImpl, check });
    assert.deepEqual(kept, ["navi-web-0.3.10.tar.gz", "navi-web-0.3.9.tar.gz"], "只要比这一版旧的正式版、按版本号取最近几个；草稿、单平台 tag、没有前端包的不算");
    assert.deepEqual(readdirSync(dir).sort(), ["navi-web-0.3.10.tar.gz", "navi-web-0.3.9.tar.gz"]);
    await assert.rejects(previousWebBuilds({ version: "0.4.0", repo: "o/app", github, dir, keep: 1, fetchImpl, check: () => { throw new Error("发布签名验不过"); } }), /发布签名验不过/, "哪一代都验不过就停");
    await assert.rejects(previousWebBuilds({ version: "0.4.0", repo: "o/app", github, dir, keep: 1, fetchImpl, check: () => ({ generation: "current", manifest: { version: "9.9.9" } }) }), /写的版本是 9\.9\.9/);
    await assert.rejects(previousWebBuilds({ version: "0.4.0", repo: "o/app", github, dir, keep: 1, fetchImpl, check: () => ({ generation: "retired", manifest: { version: "9.9.9" } }) }), /写的版本是 9\.9\.9/, "退役钥匙签的也要版本号对得上");

    // 换钥之后的头一版：0.3.9 是退役钥匙签的 —— 它和更旧的一律不预置，构建照常往下走
    const rotated = join(temporary, "presets-rotated");
    const seen = [];
    const rotatedCheck = (gz) => {
      seen.push(versionOf(gz));
      return { generation: versionOf(gz) === "0.3.10" ? "current" : "retired", manifest: { version: versionOf(gz) } };
    };
    assert.deepEqual(await previousWebBuilds({ version: "0.4.0", repo: "o/app", github, dir: rotated, keep: 4, fetchImpl, check: rotatedCheck }), ["navi-web-0.3.10.tar.gz"]);
    assert.deepEqual(seen, ["0.3.10", "0.3.9"], "碰到第一份退役钥匙签的就停，不再往前下");
    assert.deepEqual(readdirSync(rotated), ["navi-web-0.3.10.tar.gz"]);
    assert.deepEqual(await previousWebBuilds({ version: "0.4.0", repo: "o/app", github, dir: join(temporary, "presets-none"), fetchImpl, check: (gz) => ({ generation: "retired", manifest: { version: versionOf(gz) } }) }), [], "换钥后第一版：一份也不预置");
    console.log("✓ 预置之前发布的前端：比这一版旧的最近几个正式版，每份都过验签、版本号对得上；退役钥匙签的那份起往前都不预置，哪一代都验不过就停");
  }

  // ── 发布：前端包和 Linux 的 .sig 在 stage 才签，Linux 三个文件一起进草稿 ────────────────────
  {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ type: "pkcs8", format: "pem" });
    const releasePublicKey = publicKey.export({ type: "spki", format: "der" }).toString("base64");
    assert.equal(releasePublicKeyOf(pem), releasePublicKey);
    const signingRunner = join(temporary, "signing-runner");
    const github = fakeGithub(source);
    const options = { env: { RUNNER_TEMP: signingRunner }, mode: "stage", root, github, releasePublicKey };
    await assert.rejects(publishBundle(webDir, webRequest, { ...options, signingKey: "" }), /NAVI_WEB_RELEASE_SIGNING_KEY/);
    const { privateKey: wrong } = generateKeyPairSync("ed25519");
    await assert.rejects(publishBundle(webDir, webRequest, { ...options, signingKey: wrong.export({ type: "pkcs8", format: "pem" }) }), /不是一对/);
    assert.ok(!existsSync(join(signingRunner, "navi-web-signing")), "失败也删掉临时目录");
    await assert.rejects(publishBundle(webDir, { ...webRequest, publish: false }, { ...options, signingKey: pem }), /演练不执行公开发布/);
    assert.deepEqual(github.state.uploads, [], "钥匙不对、没给、演练：什么都没传");
    await publishBundle(webDir, webRequest, { ...options, signingKey: `${pem}\n` });
    assert.deepEqual(github.state.uploads, ["navi-web-0.4.0.tar.gz"]);
    assert.ok(!existsSync(join(signingRunner, "navi-web-signing")), "签好的包传完即删");
    await publishBundle(webDir, webRequest, { ...options, signingKey: pem });
    assert.deepEqual(github.state.uploads, ["navi-web-0.4.0.tar.gz"], "重跑签出来一字不差，草稿里那份核对得上、不重传");
    await assert.rejects(publishBundle(linuxDir, linuxRequest, options), /NAVI_WEB_RELEASE_SIGNING_KEY/);
    assert.equal(github.state.uploads.length, 1, "没给钥匙：Linux 包也一个都不传");
    await publishBundle(linuxDir, linuxRequest, { ...options, signingKey: pem });
    await publishBundle(linuxDir, linuxRequest, { ...options, signingKey: pem });
    const [pack, sum, sig] = ["", ".sha256", ".sig"].map((suffix) => `navi-0.4.0-linux-arm64.tar.gz${suffix}`);
    assert.deepEqual(github.state.uploads.slice(1), [pack, sum, sig], "包、校验文件、签名一起进草稿，重跑不重传");
    const uploaded = (name) => github.state.releases[0].assets.find((asset) => asset.name === name).bytes;
    // Hub 更新自己时就是这样验的（server/src/hub/program-package.ts）。
    const signs = (name) => verify(null, Buffer.from(serverPackageCanonical(name, sha256(uploaded(pack)))), publicKey, Buffer.from(uploaded(sig).toString().trim(), "base64"));
    assert.ok(signs(pack), "Hub 验得过");
    assert.ok(!signs(pack.replace("0.4.0", "0.4.1")), "换个版本号就验不过");
    await assert.rejects(publishBundle(linuxDir, linuxRequest, { ...options, mode: undefined }), /只经合并发布/);
    console.log("✓ 发布：在 stage 才签，钥匙不对或没给就停、临时文件用完即删、重跑一字不差；Linux 包、.sha256 和 Hub 验得过的 .sig 一起进草稿；不走单平台入口");
  }

  // ── 合并发布前核对各平台是同一份前端 ────────────────────────────────────
  {
    const part = (label) => ({ label });
    assert.doesNotThrow(() => assertSameWeb([{ part: part("a"), webHash }, { part: part("b"), webHash }]));
    assert.throws(() => assertSameWeb([{ part: part("Apple 芯片"), webHash }, { part: part("Windows"), webHash: "b".repeat(64) }]), /不是同一份[\s\S]*Windows：b{64}/);
    assert.throws(() => assertSameWeb([{ part: part("Windows"), webHash: undefined }]), /不是同一份/);
    console.log("✓ 合并发布：各平台装的前端指纹不一样（或者没记）就什么都不传");
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
