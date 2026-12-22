#!/usr/bin/env node
// Linux 服务器版的容器冒烟（docs/hub.md 11）：在一个没有 node、没有 git、没装过 Navi 的干净容器里照部署文档
// （docs/hub-deploy.md）的步骤走一遍 —— 建 navi 系统用户、解包到 /opt、软链 /opt/navi，再把两种多人用法各过一遍：
//
//   Hub（--workplace local）   init → 起服务（只听 127.0.0.1）→ /api/hub/health、/api/health 报对版本和前端指纹、
//                              首页发得出来、自带的前端收进了产物仓库（navi hub list-web）
//   在服务器上干活（server）   init 当场列出缺的东西（包里没有终端组件）→ 起服务 → /api/health
//
// 服务用 bin/navi 起、管理命令不带 NAVI_DATA_DIR（入口脚本缺省 /var/lib/navi，和 systemd 单元是同一个）。
//
//   node desktop/linux/scripts/smoke-server.mjs <navi-<版本>-linux-<arch>.tar.gz> [--platform linux/arm64]
//
// 要 docker。容器按包的架构选平台，在别的架构上跑会走模拟，慢一些，等服务起来最多等 3 分钟。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// 带 curl 和 CA 证书的 Debian 12，没有 node：按内容摘要钉死，冒烟用的环境不随上游变。
export const SMOKE_IMAGE = "buildpack-deps:bookworm-curl@sha256:cd11f7acb225fde8cc209fcd43d870a61a0a77cddaa7928c7f8a849ebf1c6387";

/** 容器里跑的那一段：每一步打一行「▶」，失败就 exit 非零并把服务日志倒出来。 */
export function smokeScript(name) {
  const match = /^navi-(.+)-linux-(x64|arm64)\.tar\.gz$/.exec(name);
  if (!match) throw new Error(`不是 Linux 服务器版的包名：${name}`);
  const [, version] = match;
  return `
set -eu
step() { printf '▶ %s\\n' "$*"; }
fail() { printf '✕ %s\\n' "$*"; for log in /tmp/*.log; do [ -f "$log" ] && { echo "── $log"; tail -n 80 "$log"; }; done; exit 1; }
wait_ok() { # <地址> <期望出现的字样>
  i=0
  while [ $i -lt 180 ]; do
    body=$(curl -fsS --max-time 5 "$1" 2>/dev/null || true)
    case "$body" in *"$2"*) printf '%s\\n' "$body"; return 0;; esac
    i=$((i + 1)); sleep 1
  done
  fail "$1 一直没有回 $2"
}
as_navi() { runuser -u navi -- "$@"; }

step "容器里没有 node、没有 git"
! command -v node >/dev/null 2>&1 || fail "容器里本来就有 node，冒烟不算数"
! command -v git >/dev/null 2>&1 || fail "容器里本来就有 git，冒烟不算数"
step "核对 sha256"
cd /pkg && sha256sum -c ${name}.sha256
step "建 navi 系统用户和数据目录，解包到 /opt，软链 /opt/navi"
useradd --system --home-dir /var/lib/navi --shell /usr/sbin/nologin navi
install -d -o navi -g navi -m 0700 /var/lib/navi
tar -xzf /pkg/${name} -C /opt
ln -sfn /opt/navi-${version} /opt/navi
[ "$(stat -c %U /opt/navi-${version}/app/server/dist/cli.js)" = root ] || fail "解出来的文件不归 root"
[ ! -e /opt/navi/app/node_modules/node-pty ] || fail "包里不该有 node-pty"
step "包里的 node 不带 runtime/lib 起不来（容器里没有 libatomic），经 bin/navi 起得来"
! /opt/navi/runtime/node --version >/dev/null 2>&1 || fail "容器里本来就有 libatomic，验不出包里那一份"
as_navi /opt/navi/bin/navi --help

step "Hub：navi hub init（不带 NAVI_DATA_DIR，入口脚本缺省 /var/lib/navi）"
as_navi /opt/navi/bin/navi hub init --admin admin --public-url https://navi.example.com | tee /tmp/init-hub.out
grep -q "https://navi.example.com/claim/" /tmp/init-hub.out || fail "init 没有打印领取链接"
[ -f /var/lib/navi/navi.db ] || fail "库没有写进 /var/lib/navi"
step "Hub：起服务（PORT=4317，只听 127.0.0.1）"
cd /var/lib/navi
as_navi env PORT=4317 NAVI_LISTEN_HOST=127.0.0.1 NODE_ENV=production /opt/navi/bin/navi serve > /tmp/hub.log 2>&1 &
hub=$!
cd /
wait_ok http://127.0.0.1:4317/api/hub/health '"ok":true'
step "Hub：/api/health 报版本和前端指纹"
health=$(wait_ok http://127.0.0.1:4317/api/health '"version"')
printf '%s\\n' "$health"
hash=$(sed -n 's/.*"webHash":"\\([0-9a-f]\\{64\\}\\)".*/\\1/p' /opt/navi/app/web/build-manifest.json)
case "$health" in *"$hash"*) ;; *) fail "/api/health 报的指纹不是包里那份前端（$hash）";; esac
step "Hub：首页发得出来（自带的前端）"
curl -fsS -o /tmp/index.html -w 'HTTP %{http_code} %{content_type}\\n' http://127.0.0.1:4317/
grep -q 'navi-web-hash' /tmp/index.html || fail "首页没有盖前端指纹"
step "Hub：自带的前端收进了产物仓库"
as_navi /opt/navi/bin/navi hub list-web | tee /tmp/list-web.out
grep -q "随 Hub 安装" /tmp/list-web.out || fail "产物仓库里没有随 Hub 安装的那份前端"
step "Hub：只听回环"
! curl -fsS --max-time 3 "http://$(hostname -i | cut -d' ' -f1):4317/api/hub/health" >/dev/null 2>&1 || fail "Hub 听在了非回环地址上"
kill $hub; wait $hub 2>/dev/null || true

step "在服务器上干活：navi hub init --workplace server"
install -d -o navi -g navi -m 0700 /var/lib/navi-work
as_navi env NAVI_DATA_DIR=/var/lib/navi-work /opt/navi/bin/navi hub init --workplace server --admin admin | tee /tmp/init-server.out
grep -q "终端组件" /tmp/init-server.out || fail "init 没有说清包里不带终端组件"
step "在服务器上干活：起服务"
cd /var/lib/navi-work
as_navi env NAVI_DATA_DIR=/var/lib/navi-work PORT=4318 NAVI_LISTEN_HOST=127.0.0.1 NODE_ENV=production /opt/navi/bin/navi serve > /tmp/work.log 2>&1 &
work=$!
cd /
wait_ok http://127.0.0.1:4318/api/health '"ok":true'
kill $work; wait $work 2>/dev/null || true
step "✓ 冒烟通过"
`;
}

export function smokeServer(tarball, { platform, image = SMOKE_IMAGE } = {}) {
  const file = resolve(tarball);
  if (!existsSync(file) || !existsSync(`${file}.sha256`)) throw new Error(`${file} 或它的 .sha256 不存在`);
  const name = basename(file);
  const arch = /-linux-(x64|arm64)\.tar\.gz$/.exec(name)?.[1];
  platform ??= arch === "arm64" ? "linux/arm64" : "linux/amd64";
  if (!readFileSync(`${file}.sha256`, "utf8").includes(name)) throw new Error(`${name}.sha256 里写的不是 ${name}`);
  const result = spawnSync("docker", ["run", "--rm", "--platform", platform, "-v", `${dirname(file)}:/pkg:ro`, image, "sh", "-c", smokeScript(name)], { stdio: "inherit" });
  if (result.status !== 0) throw new Error(`容器冒烟失败（退出码 ${result.status ?? result.signal}）`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { platform: { type: "string" }, image: { type: "string" } } });
  try {
    if (positionals.length !== 1) throw new Error("用法：node desktop/linux/scripts/smoke-server.mjs <navi-<版本>-linux-<arch>.tar.gz> [--platform linux/arm64]");
    smokeServer(positionals[0], values);
  } catch (error) {
    console.error(`✕ ${error.message}`);
    process.exitCode = 1;
  }
}
