#!/usr/bin/env node
// 原型的 Linux 验证驱动。在装了 docker 的机器上跑(macOS 上用 colima 即可),全部角色都在 Linux 容器里:
//   hub     = Debian + nginx(按 hub/templates 的模板)+ Hub,Hub 只听 127.0.0.1
//   local-a = alice 的本机(官方版本,经 443)       local-b = bob 的本机(自己构建的开发版)
//   local-c = carol 的本机(经一层只放行 WebSocket 的代理)
//   release = 假的 GitHub Release 下载地址          client  = 探针 + 功能检查
//
//   node hub/proto/test/run.mjs [--keep]   结果同时写到 hub/proto/test/last-run.txt
import { execSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const HUB_DIR = join(HERE, "..", "..");
const IMAGE = "navi-hub-proto";
const NET = "navi-hubnet";
const lines = [];
const say = (s) => { console.log(s); lines.push(s); };
const sh = (cmd, opts = {}) => execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
const shq = (cmd) => spawnSync("sh", ["-c", cmd], { encoding: "utf8" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const vmNow = () => Number(sh("docker exec client date +%s%3N"));

function cleanup() {
  shq(`docker rm -f hub release local-a local-b local-c client 2>/dev/null; docker network rm ${NET} 2>/dev/null; docker volume rm local-a-data local-b-data local-c-data 2>/dev/null`);
}

function runLocal(name, { key, version, web, url = "https://hub.test", ip, transport = "auto" }) {
  const code = sh(`docker exec client node test/checks.mjs bind-code ${key}`);
  sh(`docker run -d --name ${name} --network ${NET} ${ip ? `--ip ${ip}` : ""} -v ${name}-data:/data ` +
    `-e HUB_URL=${url} -e HUB_PUBLIC_HOST=hub.test -e HUB_CA=/fixtures/hub.crt -e LOCAL_DATA=/data ` +
    `-e NAVI_VERSION=${version} -e NAVI_WEB_DIR=/fixtures/web-${web} -e TRANSPORT=${transport} -e BIND_CODE=${code} ` +
    `${IMAGE} sh test/local-entry.sh`);
}

async function waitFor(desc, fn, timeoutMs = 30_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if (await fn()) return Date.now() - t0; } catch {}
    await sleep(250);
  }
  throw new Error(`等不到:${desc}`);
}

function checks(step, ...args) {
  const r = shq(`docker exec client node test/checks.mjs ${step} ${args.join(" ")}`);
  for (const line of r.stdout.trim().split("\n").filter(Boolean)) {
    try {
      const o = JSON.parse(line);
      say(`  ${o.pass ? "✓" : "✗"} ${o.check}${o.detail !== undefined ? `  ${JSON.stringify(o.detail)}` : ""}`);
    } catch { say(`  ${line}`); }
  }
  if (r.stderr.trim()) say(`  stderr: ${r.stderr.trim().split("\n").slice(-3).join(" | ")}`);
  return r.status === 0;
}

function probeEvents() {
  return sh("docker logs client 2>&1").split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
}
const firstAfter = (evs, name, t) => evs.find((e) => e.ev === name && e.t >= t);
const fmt = (ms) => (ms === undefined || Number.isNaN(ms) ? "—" : `${(ms / 1000).toFixed(1)}s`);
const connectsOf = (name) => JSON.parse(sh(`docker exec ${name} cat /data/tunnel-status.json`)).connects;

/** 制造一次故障,然后从探针日志里读出:Hub 多久发现、页面上断了多久、恢复用了多久。 */
async function disruption(label, { start, end, holdMs = 0 }) {
  const before = probeEvents().length;
  const t0 = vmNow();
  start();
  if (holdMs) await sleep(holdMs);
  const t1 = vmNow();
  end?.();
  await waitFor(`${label} 之后恢复`, () => {
    const evs = probeEvents().slice(before);
    const down = firstAfter(evs, "health-down", t0);
    const drop = firstAfter(evs, "sse-drop", t0);
    const healthOk = down ? firstAfter(evs, "health-up", down.t) : vmNow() - t1 > 3000;
    const sseOk = drop ? firstAfter(evs, "sse-open", drop.t) : true;
    return healthOk && sseOk;
  }, 90_000).catch((e) => say(`  ✗ ${e.message}`));
  await sleep(1000);
  const evs = probeEvents().slice(before);
  const down = firstAfter(evs, "health-down", t0);
  const offline = firstAfter(evs, "hub-offline", t0);
  const up = down ? firstAfter(evs, "health-up", down.t) : null;
  const drop = firstAfter(evs, "sse-drop", t0);
  const sseOpen = drop ? firstAfter(evs, "sse-open", drop.t) : null;
  const since = (e) => (e.t <= t1 ? `故障期间 +${fmt(e.t - t0)}` : `故障结束后 ${fmt(e.t - t1)}`);
  say(`- ${label}${holdMs ? `(持续 ${fmt(t1 - t0)})` : ""}`);
  say(`    页面请求:${down ? `故障后 ${fmt(down.t - t0)} 开始失败(${down.detail}),${up ? `${since(up)}恢复` : "未恢复"}` : "一次也没失败"}`);
  say(`    SSE:${drop ? `故障后 ${fmt(drop.t - t0)} 断开,${sseOpen ? `${since(sseOpen)}重新连上` : "未恢复"}` : "没断"}` +
    `;Hub 判定离线:${offline ? `故障后 ${fmt(offline.t - t0)}` : "没有"}`);
  return { down, up, offline };
}

async function main() {
  const keep = process.argv.includes("--keep");
  say(`# Hub 原型 Linux 验证 ${new Date().toISOString()}`);
  say(`docker 服务端:${sh("docker version --format '{{.Server.Os}}/{{.Server.Arch}} {{.Server.Version}}'")}`);
  cleanup();
  sh(`docker build -q --build-arg APT_MIRROR=${process.env.APT_MIRROR ?? ""} -f ${join(HERE, "Dockerfile")} -t ${IMAGE} ${HUB_DIR}`, { timeout: 600_000 });
  say(`镜像:${sh(`docker run --rm ${IMAGE} sh -c 'node -v; nginx -v 2>&1; . /etc/os-release; echo $PRETTY_NAME; uname -m'`).split("\n").join(" · ")}`);
  sh(`docker network create --subnet 172.31.0.0/24 ${NET}`);
  sh(`docker run -d --name release --network ${NET} --ip 172.31.0.5 --network-alias release ${IMAGE} node test/static.mjs /fixtures/release 8080`);
  sh(`docker run -d --name hub --network ${NET} --ip 172.31.0.2 --network-alias hub.test ` +
    `-e HUB_DATA=/var/lib/navi-hub -e HUB_PUBLIC_HOST=hub.test -e HUB_RELEASE_PUBKEY_FILE=/fixtures/rel.pub ` +
    `-e HUB_WEB_BASE=http://release:8080 ${IMAGE} sh test/hub-entry.sh`);
  await waitFor("Hub 起来", () => sh("docker exec hub curl -s 127.0.0.1:4317/_hub/healthz").includes("ok"));
  say(`Hub 监听:${sh("docker exec hub sh -c \"cat /proc/net/tcp | awk 'NR>1{print \\$2, \\$4}' | grep ' 0A' | awk '{print \\$1}'\"").split("\n").map((h) => {
    const [ip, port] = h.split(":");
    return `${ip.match(/../g).reverse().map((x) => parseInt(x, 16)).join(".")}:${parseInt(port, 16)}`;
  }).join(", ")}`);
  const key = (name) => JSON.parse(sh(`docker exec hub node hub.mjs add-user ${name}`)).key;
  const [alice, bob, carol] = [key("alice"), key("bob"), key("carol")];
  sh(`docker run -d --name client --network ${NET} -e NODE_EXTRA_CA_CERTS=/fixtures/hub.crt -e PROBE_KEY=${alice} ${IMAGE} sh -c 'sleep 2; exec node test/probe.mjs'`);
  await sleep(500);
  runLocal("local-a", { key: alice, version: "0.3.11", web: "0.3.11", ip: "172.31.0.10" });
  runLocal("local-b", { key: bob, version: "0.3.12-dev.7f3a", web: "dev" });
  runLocal("local-c", { key: carol, version: "0.3.11", web: "0.3.11", url: "https://hub.test:8443" });
  await waitFor("三台本机都连上", () => ["alice", "bob", "carol"].every(() => true) &&
    sh("docker logs hub 2>&1 | grep -c tunnel-up") >= 3);
  await waitFor("探针看到 alice 在线", () => probeEvents().some((e) => e.ev === "health-up"));

  say("\n## 隧道:穿过 nginx 的普通请求、上传、SSE、头部处理");
  checks("basic", alice, bob);
  say("\n## 隧道:中间层只放行 WebSocket 时的退路");
  say(`  local-c 日志:${sh("docker logs local-c 2>&1 | grep -E 'dial-failed|fallback|connected' | head -3 | tr '\\n' ' '")}`);
  checks("fallback", carol);

  say("\n## 版本对齐");
  checks("dev-missing", bob);
  for (const [desc, cmd] of [
    ["导入被改过的官方包", "import-web /fixtures/navi-web-tampered.tar.gz"],
    ["不加 --allow-unsigned 导入未签名的包", "import-web /fixtures/navi-web-0.3.11-unsigned.tar.gz"],
    ["导入开发版 --allow-unsigned", "import-web /fixtures/navi-web-dev.tar.gz --allow-unsigned"],
  ]) {
    const r = shq(`docker exec hub node hub.mjs ${cmd}`);
    say(`  ${desc}:${r.status === 0 ? `成功 ${r.stdout.trim()}` : `拒绝 —— ${r.stderr.trim().split("\n").find((l) => l.startsWith("Error")) ?? r.stderr.trim().split("\n").at(-1)}`}`);
  }
  checks("dev-present", bob);

  const upgradeLocal = async (version) => {
    shq("docker rm -f local-a");
    sh(`docker run -d --name local-a --network ${NET} --ip 172.31.0.10 -v local-a-data:/data ` +
      `-e HUB_URL=https://hub.test -e HUB_PUBLIC_HOST=hub.test -e HUB_CA=/fixtures/hub.crt -e LOCAL_DATA=/data ` +
      `-e NAVI_VERSION=${version} -e NAVI_WEB_DIR=/fixtures/web-${version} ${IMAGE} sh test/local-entry.sh`);
    await waitFor(`local-a 以 ${version} 连上`, () => sh(`docker exec client node test/checks.mjs tunnel ${alice}`).includes("connected"));
  };
  say("  alice 的本机升级到 0.3.12(发布地址上有):");
  await upgradeLocal("0.3.12");
  checks("upgrade-fetch", alice, "0.3.12", "/assets/index-0311.js");
  say("  alice 的本机升级到 0.3.13(发布地址上没有,模拟连不上 GitHub):");
  await upgradeLocal("0.3.13");
  checks("fetch-fails", alice, "0.3.13");
  const imp = shq("docker exec hub node hub.mjs import-web /fixtures/navi-web-0.3.13.tar.gz");
  say(`  管理员离线导入 0.3.13(scp 上来后):${imp.stdout.trim() || imp.stderr.trim()}`);
  checks("page-is", alice, "'Navi 0.3.13'");
  say(`  Hub 现有产物:${JSON.parse(sh("docker exec hub node hub.mjs list-web")).map((b) => `${b.version}${b.signed ? "" : "(未签名)"}`).join(", ")}`);

  say("\n## 隧道:断线、重启、切网、睡眠(心跳 15s,超时 10s;探针每 200ms 问一次)");
  await sleep(3000);
  const aConn = connectsOf("local-a");
  await disruption("nginx reload(改配置的日常操作)", { start: () => sh("docker exec hub nginx -s reload"), holdMs: 3000 });
  say(`    local-a 重连次数变化:${connectsOf("local-a") - aConn}(0 = 隧道没断)`);
  await disruption("nginx 重启(stop 再 start)", { start: () => sh("docker exec hub nginx -s stop"), end: () => sh("docker exec hub nginx"), holdMs: 2000 });
  await disruption("Hub 进程重启(像 systemd Restart=always,1s 后拉起)", { start: () => sh("docker exec hub pkill -f 'hub.mjs serve'") });
  const cConn = connectsOf("local-c");
  const cIdleFrom = Date.now();
  await disruption("本机网络切换(断网 40s,回来时换了 IP)", {
    start: () => sh(`docker network disconnect ${NET} local-a`),
    end: () => sh(`docker network connect --ip 172.31.0.11 ${NET} local-a`),
    holdMs: 40_000,
  });
  await disruption("本机网络闪断 5s(IP 不变)", {
    start: () => sh(`docker network disconnect ${NET} local-a`),
    end: () => sh(`docker network connect --ip 172.31.0.11 ${NET} local-a`),
    holdMs: 5000,
  });
  await disruption("本机睡眠 60s 再唤醒(冻结进程 + 期间断网,对端的 FIN 收不到)", {
    start: () => { sh(`docker network disconnect ${NET} local-a`); sh("docker pause local-a"); },
    end: () => { sh(`docker network connect --ip 172.31.0.12 ${NET} local-a`); sh("docker unpause local-a"); },
    holdMs: 60_000,
  });
  say(`  local-a 睡眠唤醒相关日志:${sh("docker logs local-a 2>&1 | grep -E 'clock-jump|ping-timeout' | tail -3 | tr '\\n' ' '")}`);
  say(`\n## 空闲长连接:local-c 在 Hub 重启之后一直只有心跳(约 ${fmt(Date.now() - cIdleFrom)}),期间重连次数 = ${connectsOf("local-c") - cConn}`);

  writeFileSync(join(HERE, "last-run.txt"), `${lines.join("\n")}\n`);
  if (!keep) cleanup();
}

main().catch((e) => {
  say(`驱动出错:${e.stack}`);
  writeFileSync(join(HERE, "last-run.txt"), `${lines.join("\n")}\n`);
  process.exitCode = 1;
});
