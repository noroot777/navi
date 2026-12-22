#!/usr/bin/env node
// 打 Navi 的 Linux 服务器版（docs/hub.md 10.1、11）：`navi-<版本>-linux-<x64|arm64>.tar.gz`，附 `.sha256`。
// 两种多人用法（Hub、在服务器上干活）都用这一个包，区别只在 `navi hub init --workplace …`。
//
//   node desktop/linux/scripts/bundle-server.mjs --version 0.4.0 [--arch x64|arm64] [--out 目录] [--web-builds 目录]
//
// 包里：
//
//   navi-<版本>/bin/navi            sh 入口（desktop/linux/bin/navi）：数据目录缺省 /var/lib/navi，exec 自带 node 跑 cli.js
//   navi-<版本>/runtime/node        自带的 node（与桌面版同一个 NODE_VERSION，按写死的 sha256 校验）+ LICENSE
//   navi-<版本>/runtime/lib/        node 要的 libatomic.so.1：官方 Linux 版 node 动态链接它，最小安装的 Debian/Ubuntu
//                                   上没有（容器冒烟实测）。取自 Debian 12 的 libatomic1 包，同样按 sha256 校验
//   navi-<版本>/app/                与仓库同形的产物（server 认代码根 = server/dist 往上两级）：server、mcp、shared 源码、
//                                   web/dist + web/build-manifest.json、生产依赖
//   navi-<版本>/app/web-builds/     预置的前端产物包（Hub 启动时收进产物仓库，hub/bundled-web.ts 认的就是这里）
//   navi-<版本>/templates/          navi.service、nginx-navi.conf
//
// 不带 node-pty（终端组件）和 playwright（浏览器自动化）：Hub 用不到，server 那边缺了它们照常起（终端回 503）。
// 生产依赖一律是纯 JS —— 装依赖不跑任何安装脚本，装完逐个查，有原生模块（.node）就停，所以在 mac 上也能打
// 两个架构的包，不编译任何东西。和桌面版共用的那几步（下载 node 并校验、构建与拷产物、依赖缓存）在
// desktop/shared/runtime-bundle.mjs。
//
// 环境变量：NAVI_LINUX_SKIP_BUILD=1 跳过 `npm run build`；NAVI_LINUX_CACHE=<目录> 换缓存位置（缺省 desktop/linux/build/cache）。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { arch as hostArch, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readEnv } from "../../../scripts/env.mjs";
import { linuxServerName } from "../../shared/release-assets.mjs";
import { NODE_VERSION, REPO, buildProducts, cachedDependencies, copyProducts, dependencyKey, fetchNode, run, say, sha256Of, unpackOnce } from "../../shared/runtime-bundle.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/** nodejs.org 上 `node-<NODE_VERSION>-linux-<arch>.tar.xz` 的 sha256（SHASUMS256.txt）。 */
export const LINUX_NODE = {
  x64: "5c063e46bab0fbc1c17cc445d7ff129cbdcd0471be6ed83b6ab864f8143bc864",
  arm64: "89e1853138db51e8b82d3e98ba9c0d3f2956a28e5e55ea1b7e12d25aae92d5dd",
};

/**
 * Debian 12（bookworm）的 libatomic1：先从 deb.debian.org 取，那一版被新的点版本换下去之后从 snapshot.debian.org
 * 按内容（sha1）取同一个文件。两处都按 sha256 校验。
 */
export const LIBATOMIC = {
  x64: { deb: "libatomic1_12.2.0-14+deb12u1_amd64.deb", sha256: "fbd4e154a6b444229ea002cc209df099209c0adc09102e5fd21239a3d2b55e2d", sha1: "51df84ebc749ee14542a77b065bede43edbc3cd0", triplet: "x86_64-linux-gnu" },
  arm64: { deb: "libatomic1_12.2.0-14+deb12u1_arm64.deb", sha256: "1693aa13ce2b30d061a519fc28b77b9bab8c8e45804ced5969d99821e1bc2159", sha1: "8305bb913b3f823413cb7b2bb350271a6e994d82", triplet: "aarch64-linux-gnu" },
};

export const serverPackageName = linuxServerName;
export const serverPackageRoot = (version) => `navi-${version}`;

/** 包里非有不可的东西（verify 和冒烟都按它查）；`ABSENT` 是一样都不许有的。 */
export const REQUIRED_ENTRIES = [
  "bin/navi", "runtime/node", "runtime/LICENSE", "runtime/lib/libatomic.so.1",
  "app/package.json", "app/server/dist/cli.js", "app/server/dist/index.js", "app/mcp/dist/index.js", "app/shared/src/index.ts",
  "app/web/dist/index.html", "app/web/build-manifest.json", "app/node_modules/hono/package.json",
  "templates/navi.service", "templates/nginx-navi.conf",
];
export const ABSENT = ["app/node_modules/node-pty", "app/node_modules/playwright-core", "app/node_modules/playwright"];

const TEMPLATES = ["hub/templates/navi.service", "hub/templates/nginx-navi.conf"];

const fail = (line) => { throw new Error(line); };

/** 生产依赖里的原生模块：Linux 服务器版不带任何一个（跨平台打包、不编译），有就是依赖变了，要停下来想清楚。 */
export function nativeModules(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) nativeModules(path, found);
    else if (entry.isFile() && entry.name.endsWith(".node")) found.push(path);
  }
  return found;
}

/** 系统 tar 打包：属主一律记成 root（root 解包时才不会落成打包机上那个用户的 uid），mac 的 bsdtar 不夹带 `._` 和扩展属性。 */
export function tarArgs(flavor, archive, dir, name) {
  return flavor === "gnu"
    ? ["--sort=name", "--owner=0", "--group=0", "--numeric-owner", "-czf", archive, "-C", dir, name]
    : ["--uid", "0", "--gid", "0", "--no-mac-metadata", "--no-xattrs", "-czf", archive, "-C", dir, name];
}

/** ar 归档（.deb 的外壳）里叫 `name` 的那个成员。 */
export function arMember(archive, name) {
  if (archive.subarray(0, 8).toString("latin1") !== "!<arch>\n") fail("不是 ar 归档");
  for (let at = 8; at + 60 <= archive.length;) {
    const member = archive.subarray(at, at + 16).toString("latin1").trim().replace(/\/$/, "");
    const size = Number(archive.subarray(at + 48, at + 58).toString("latin1").trim());
    if (member === name) return archive.subarray(at + 60, at + 60 + size);
    at += 60 + size + (size % 2);
  }
  fail(`ar 归档里没有 ${name}`);
}

async function fetchLibatomic(cache, arch) {
  const { deb, sha256, sha1, triplet } = LIBATOMIC[arch];
  const file = join(cache, deb);
  if (!existsSync(file) || (await sha256Of(file)) !== sha256) {
    let got = null;
    for (const url of [`https://deb.debian.org/debian/pool/main/g/gcc-12/${deb}`, `https://snapshot.debian.org/file/${sha1}`]) {
      say(`▶ 下载 ${deb}（${new URL(url).host}）`);
      const response = await fetch(url).catch(() => null);
      if (!response?.ok) continue;
      const body = Buffer.from(await response.arrayBuffer());
      if (createHash("sha256").update(body).digest("hex") === sha256) { got = body; break; }
      say(`  ${url} 下回来的 sha256 对不上，不用`);
    }
    if (!got) fail(`${deb} 下载不到或者 sha256 对不上`);
    writeFileSync(`${file}.part`, got);
    renameSync(`${file}.part`, file);
  }
  return unpackOnce(cache, deb.replace(/\.deb$/, ""), "libatomic.so.1", (unpacking) => {
    writeFileSync(join(unpacking, "data.tar.xz"), arMember(readFileSync(file), "data.tar.xz"));
    run("tar", ["-xJf", join(unpacking, "data.tar.xz"), "-C", unpacking, `./usr/lib/${triplet}/libatomic.so.1.2.0`]);
    renameSync(join(unpacking, "usr", "lib", triplet, "libatomic.so.1.2.0"), join(unpacking, "libatomic.so.1"));
    rmSync(join(unpacking, "usr"), { recursive: true, force: true });
    rmSync(join(unpacking, "data.tar.xz"), { force: true });
  });
}

const tarFlavor = () => (/GNU tar/.test(spawnSync("tar", ["--version"], { encoding: "utf8" }).stdout ?? "") ? "gnu" : "bsd");

export async function bundleServer({ version, arch = hostArch(), out = join(HERE, "..", "build"), webBuilds, skipBuild = false, cache }) {
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version ?? "")) fail(`--version 要给一个版本号（例如 0.4.0）：${version}`);
  if (!LINUX_NODE[arch]) fail(`--arch 只能是 ${Object.keys(LINUX_NODE).join(" 或 ")}：${arch}`);
  cache = resolve(cache || readEnv(process.env, "NAVI_LINUX_CACHE") || join(HERE, "..", "build", "cache"));
  out = resolve(out);

  // ── 1. 产物 ────────────────────────────────────────────────────────────────
  await buildProducts({ skip: skipBuild });

  // ── 2. node ────────────────────────────────────────────────────────────────
  const archiveName = `node-${NODE_VERSION}-linux-${arch}.tar.xz`;
  const archive = await fetchNode(cache, archiveName, LINUX_NODE[arch]);
  const nodeHome = unpackOnce(cache, archiveName.replace(/\.tar\.xz$/, ""), "bin/node",
    (unpacking) => run("tar", ["-xJf", archive, "-C", unpacking, "--strip-components", "1"]));
  const libatomic = await fetchLibatomic(cache, arch);

  // ── 3. 生产依赖：纯 JS，不带 node-pty 和 playwright，不跑安装脚本 ──────────────
  const deps = cachedDependencies(cache, dependencyKey("linux server\nnpm ci --omit=dev --omit=optional --ignore-scripts\nwithout node-pty\n"), (stage) => {
    say("▶ 安装生产依赖（不带 node-pty、playwright，不跑安装脚本）");
    run("npm", ["ci", "--omit=dev", "--omit=optional", "--ignore-scripts", "--workspace=@navi/server", "--workspace=@navi/mcp", "--no-audit", "--no-fund"], { cwd: stage });
    // node-pty 是 server 的正式依赖（桌面版要它）：这里整包拿掉，连同只有它用的 node-addon-api。
    for (const name of ["node-pty", "node-addon-api"]) rmSync(join(stage, "node_modules", name), { recursive: true, force: true });
    const native = nativeModules(join(stage, "node_modules"));
    if (native.length) fail(`生产依赖里有原生模块，Linux 服务器版不能跨平台打包：${native.slice(0, 5).join("、")}`);
  });

  // ── 4. 组装 ────────────────────────────────────────────────────────────────
  const root = join(out, serverPackageRoot(version));
  const app = join(root, "app");
  say(`▶ 组装 ${root}`);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, "bin"), { recursive: true });
  mkdirSync(join(root, "runtime"), { recursive: true });
  mkdirSync(join(root, "templates"), { recursive: true });
  copyFileSync(join(REPO, "desktop/linux/bin/navi"), join(root, "bin", "navi"));
  chmodSync(join(root, "bin", "navi"), 0o755);
  copyFileSync(join(nodeHome, "bin", "node"), join(root, "runtime", "node"));
  chmodSync(join(root, "runtime", "node"), 0o755);
  copyFileSync(join(nodeHome, "LICENSE"), join(root, "runtime", "LICENSE"));
  mkdirSync(join(root, "runtime", "lib"));
  copyFileSync(join(libatomic, "libatomic.so.1"), join(root, "runtime", "lib", "libatomic.so.1"));
  writeFileSync(join(root, "runtime", "lib", "SOURCE"), `libatomic.so.1 取自 Debian 12 的 ${LIBATOMIC[arch].deb}（sha256 ${LIBATOMIC[arch].sha256}），GCC 运行库，GPL-3.0 附运行库例外。\n`);
  cpSync(join(deps, "node_modules"), join(app, "node_modules"), { recursive: true, verbatimSymlinks: true });
  copyProducts(app);
  // web 不进生产依赖，它那条 workspace 软链指向一个没有 package.json 的目录。
  rmSync(join(app, "node_modules", "@navi", "web"), { force: true });
  for (const template of TEMPLATES) copyFileSync(join(REPO, template), join(root, "templates", template.split("/").pop()));
  const presets = webBuilds ? readdirSync(webBuilds).filter((name) => /^navi-web-.+\.tar\.gz$/.test(name)).sort() : [];
  mkdirSync(join(app, "web-builds"), { recursive: true });
  for (const name of presets) copyFileSync(join(webBuilds, name), join(app, "web-builds", name));
  for (const rel of REQUIRED_ENTRIES) if (!existsSync(join(root, rel))) fail(`组装出来的包里没有 ${rel}`);
  for (const rel of ABSENT) if (existsSync(join(root, rel))) fail(`包里不该有 ${rel}`);

  // ── 5. 自检：本机就是这个架构的 Linux 时，拿包里的 node 从包里的目录加载一遍 ──────────
  if (platform() === "linux" && hostArch() === arch) {
    const smoke = spawnSync(join(root, "runtime", "node"), ["--input-type=module", "-e", `
      await import("node:sqlite");
      const mcp = await import("@navi/shared/mcp");
      if (!mcp.NAVI_MCP_SERVER_NAME) process.exit(3);
      console.log(process.version);
    `], { cwd: join(app, "server"), encoding: "utf8", env: { ...process.env, LD_LIBRARY_PATH: join(root, "runtime", "lib") } });
    if (smoke.status !== 0 || smoke.stdout.trim() !== NODE_VERSION) fail(`自检失败：包里的 node 加载不了 sqlite / shared 源码\n${smoke.stdout}${smoke.stderr}`);
    const help = spawnSync(join(root, "bin", "navi"), ["--help"], { encoding: "utf8", env: { ...process.env, NAVI_DATA_DIR: join(out, ".selfcheck-data") } });
    rmSync(join(out, ".selfcheck-data"), { recursive: true, force: true });
    if (help.status !== 0 || !help.stdout.includes("navi serve")) fail(`自检失败：bin/navi --help 没有正常回答\n${help.stdout}${help.stderr}`);
    say(`✓ 自检：包里的 node ${NODE_VERSION} 能加载 sqlite 与 shared 源码，bin/navi 能起`);
  } else {
    say(`· 本机不是 linux-${arch}，跳过运行自检（容器冒烟见 desktop/linux/scripts/smoke-server.mjs）`);
  }

  // ── 6. 打包 ────────────────────────────────────────────────────────────────
  const name = serverPackageName(version, arch);
  const file = join(out, name);
  rmSync(file, { force: true });
  run("tar", tarArgs(tarFlavor(), file, out, serverPackageRoot(version)), { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const sha256 = await sha256Of(file);
  writeFileSync(`${file}.sha256`, `${sha256}  ${name}\n`);
  say(`✓ ${file}（预置前端 ${presets.length} 份）\n  sha256 ${sha256}`);
  return { file, name, sha256, root, presets };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { version: { type: "string" }, arch: { type: "string" }, out: { type: "string" }, "web-builds": { type: "string" } } });
  bundleServer({
    version: values.version, arch: values.arch, out: values.out, webBuilds: values["web-builds"],
    skipBuild: readEnv(process.env, "NAVI_LINUX_SKIP_BUILD") === "1",
  }).catch((error) => { console.error(`✕ ${error.message}`); process.exitCode = 1; });
}
