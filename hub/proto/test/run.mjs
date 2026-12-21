#!/usr/bin/env node
// 原型的 Linux 验证驱动。在装了 docker 的机器上跑(macOS 上用 colima 即可),全部角色都在 Linux 容器里:
//   hub     = Debian + nginx(按 hub/templates 的模板)+ Hub,Hub 只听 127.0.0.1
//   local-a = alice 的本机(官方版本,经 443)       local-b = bob 的本机(自己构建的开发版)
//   local-c = carol 的本机(经一层只放行 WebSocket 的代理)
//   local-d = dave 的本机(自己构建、却沿用官方版本号)
//   release = 假的 GitHub Release 下载地址          client  = 探针 + 功能检查
//
//   node hub/proto/test/run.mjs [--keep]   结果同时写到 hub/proto/test/last-run.txt;任何一项不过就非零退出
//
// 这一轮创建的容器、网络、卷都带 `navi-hub-proto.run=<本轮编号>` 标签、名字带本轮前缀,
// 清理只按这个标签找 —— 不碰机器上任何别的 Docker 资源,两轮并行也互不清场。
import { execSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const HUB_DIR = join(HERE, "..", "..");
// 本轮用的镜像按 docker build 返回的 image id 引用,不按公共 tag:两轮并行时,别的检出后构建的
// 镜像会抢走 tag,按 tag 起容器就可能混用两份源码。
let IMAGE = "";
const RUN = randomBytes(3).toString("hex");
const LABEL = `navi-hub-proto.run=${RUN}`;
const N = (role) => `nhp-${RUN}-${role}`;
const NET = N("net");
let SUBNET = "";
const ip = (last) => `${SUBNET}.${last}`;
const lines = [];
const failures = [];
const say = (s) => { console.log(s); lines.push(s); };
const fail = (msg) => { failures.push(msg); say(`  ✗ ${msg}`); };
const sh = (cmd, opts = {}) => execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
const shq = (cmd) => spawnSync("sh", ["-c", cmd], { encoding: "utf8" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const vmNow = () => Number(sh(`docker exec ${N("client")} date +%s%3N`));
const exec = (role, cmd) => sh(`docker exec ${N(role)} ${cmd}`);

/** 只清本轮自己建的。 */
function cleanup() {
  shq(`ids=$(docker ps -aq --filter label=${LABEL}); [ -n "$ids" ] && docker rm -f $ids >/dev/null`);
  shq(`docker network rm ${NET} >/dev/null 2>&1`);
  shq(`ids=$(docker volume ls -q --filter label=${LABEL}); [ -n "$ids" ] && docker volume rm $ids >/dev/null`);
}

function createNetwork() {
  for (let i = 0; i < 10; i++) {
    const octet = 100 + Math.floor(Math.random() * 150);
    if (shq(`docker network create --label ${LABEL} --subnet 172.31.${octet}.0/24 ${NET}`).status === 0) {
      SUBNET = `172.31.${octet}`;
      return;
    }
  }
  throw new Error("建不出测试网络(172.31.100-249.0/24 都被占了?)");
}

/** 起一台本机。卷单独建,带本轮标签;换版本时删容器、留卷,还是同一台机器。 */
function startLocal(role, { code, version, web, url = "https://hub.test", lastOctet, transport = "auto" }) {
  shq(`docker volume create --label ${LABEL} ${N(role)}-data >/dev/null`);
  sh(`docker run -d --label ${LABEL} --name ${N(role)} --network ${NET} ${lastOctet ? `--ip ${ip(lastOctet)}` : ""} -v ${N(role)}-data:/data ` +
    `-e HUB_URL=${url} -e HUB_PUBLIC_HOST=hub.test -e HUB_CA=/fixtures/hub.crt -e LOCAL_DATA=/data ` +
    `-e NAVI_VERSION=${version} -e NAVI_WEB_DIR=/fixtures/web-${web} -e TRANSPORT=${transport} -e BIND_CODE=${code ?? ""} ` +
    `${IMAGE} sh test/local-entry.sh`);
}
const bindCode = (key) => exec("client", `node test/checks.mjs bind-code ${key}`);

async function waitFor(desc, fn, timeoutMs = 30_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if (await fn()) return Date.now() - t0; } catch {}
    await sleep(250);
  }
  throw new Error(`等不到:${desc}`);
}

/** 跑一步功能检查;任何一条 pass:false、或脚本非零退出,都记成失败。 */
function checks(step, ...args) {
  const r = shq(`docker exec ${N("client")} node test/checks.mjs ${step} ${args.join(" ")}`);
  for (const line of r.stdout.trim().split("\n").filter(Boolean)) {
    try {
      const o = JSON.parse(line);
      say(`  ${o.pass ? "✓" : "✗"} ${o.check}${o.detail !== undefined ? `  ${JSON.stringify(o.detail)}` : ""}`);
      if (!o.pass) failures.push(o.check);
    } catch { say(`  ${line}`); }
  }
  if (r.stderr.trim()) say(`  stderr: ${r.stderr.trim().split("\n").slice(-3).join(" | ")}`);
  if (r.status !== 0) failures.push(`checks ${step} 退出码 ${r.status}`);
}

/** 管理命令,并核对它该成功还是该被拒。 */
function hubCli(desc, cmd, expect) {
  const r = shq(`docker exec ${N("hub")} node hub.mjs ${cmd}`);
  const ok = r.status === 0;
  const detail = ok ? r.stdout.trim() : (r.stderr.trim().split("\n").find((l) => l.startsWith("Error")) ?? r.stderr.trim().split("\n").at(-1));
  const pass = expect === "ok" ? ok : !ok;
  say(`  ${pass ? "✓" : "✗"} ${desc}:${ok ? "成功" : "拒绝"} —— ${detail}`);
  if (!pass) failures.push(desc);
  return ok ? detail : null;
}

function probeEvents() {
  return sh(`docker logs ${N("client")} 2>&1`).split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
}
const firstAfter = (evs, name, t) => evs.find((e) => e.ev === name && e.t >= t);
const fmt = (ms) => (ms === undefined || Number.isNaN(ms) ? "—" : `${(ms / 1000).toFixed(1)}s`);
const connectsOf = (role) => JSON.parse(exec(role, "cat /data/tunnel-status.json")).connects;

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
  }, 90_000).catch((e) => fail(e.message));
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
  // 第一期验收口径(docs/hub.md 第 9 节):故障结束后 30 秒内自动恢复。
  if (down && (!up || up.t - Math.max(t1, down.t) > 30_000)) fail(`${label}:请求没在 30 秒内恢复`);
  if (drop && (!sseOpen || sseOpen.t - Math.max(t1, drop.t) > 30_000)) fail(`${label}:SSE 没在 30 秒内恢复`);
  return { down, up, offline };
}

async function main() {
  say(`# Hub 原型 Linux 验证 ${new Date().toISOString()}(本轮编号 ${RUN})`);
  say(`docker 服务端:${sh("docker version --format '{{.Server.Os}}/{{.Server.Arch}} {{.Server.Version}}'")}`);
  IMAGE = sh(`docker build -q --build-arg APT_MIRROR=${process.env.APT_MIRROR ?? ""} -f ${join(HERE, "Dockerfile")} -t navi-hub-proto ${HUB_DIR}`, { timeout: 600_000 }).split("\n").at(-1);
  if (!/^sha256:[0-9a-f]{64}$/.test(IMAGE)) throw new Error(`docker build 没给出 image id:${IMAGE}`);
  say(`镜像:${sh(`docker run --rm ${IMAGE} sh -c 'node -v; nginx -v 2>&1; . /etc/os-release; echo $PRETTY_NAME; uname -m'`).split("\n").join(" · ")}`);
  say("\n## 产物仓库(单机,Linux 上):缓存、并发导入、来源合并");
  const store = spawnSync("docker", ["run", "--rm", "--label", LABEL, IMAGE, "node", "test/store-check.mjs"], { encoding: "utf8" });
  for (const l of store.stdout.trim().split("\n")) if (!l.startsWith("结果")) say(l.replace(/^## /, "  · "));
  if (store.status !== 0) fail(`产物仓库检查不过(退出码 ${store.status})${store.stderr ? `:${store.stderr.trim()}` : ""}`);
  createNetwork();
  sh(`docker run -d --label ${LABEL} --name ${N("release")} --network ${NET} --ip ${ip(5)} --network-alias release ${IMAGE} node test/static.mjs /fixtures/release 8080`);
  sh(`docker run -d --label ${LABEL} --name ${N("hub")} --network ${NET} --ip ${ip(2)} --network-alias hub.test ` +
    `-e HUB_DATA=/var/lib/navi -e HUB_PUBLIC_HOST=hub.test -e HUB_RELEASE_PUBKEY_FILE=/fixtures/rel.pub ` +
    `-e HUB_WEB_BASE=http://release:8080 ${IMAGE} sh test/hub-entry.sh`);
  await waitFor("Hub 起来", () => exec("hub", "curl -s 127.0.0.1:4317/_hub/healthz").includes("ok"));
  const listening = exec("hub", "sh -c \"cat /proc/net/tcp | awk 'NR>1{print \\$2, \\$4}' | grep ' 0A' | awk '{print \\$1}'\"").split("\n").map((h) => {
    const [a, port] = h.split(":");
    return `${a.match(/../g).reverse().map((x) => parseInt(x, 16)).join(".")}:${parseInt(port, 16)}`;
  });
  say(`Hub 容器里的监听:${listening.join(", ")}`);
  if (!listening.includes("127.0.0.1:4317") || listening.some((l) => l.endsWith(":4317") && l !== "127.0.0.1:4317")) fail("Hub 应当只听 127.0.0.1:4317");
  const key = (name) => JSON.parse(exec("hub", `node hub.mjs add-user ${name}`)).key;
  const [alice, bob, carol, dave] = [key("alice"), key("bob"), key("carol"), key("dave")];
  sh(`docker run -d --label ${LABEL} --name ${N("client")} --network ${NET} -e NODE_EXTRA_CA_CERTS=/fixtures/hub.crt -e PROBE_KEY=${alice} ${IMAGE} sh -c 'sleep 2; exec node test/probe.mjs'`);
  await sleep(500);
  startLocal("local-a", { code: bindCode(alice), version: "0.3.11", web: "0.3.11", lastOctet: 10 });
  startLocal("local-b", { code: bindCode(bob), version: "0.3.12-dev.7f3a", web: "dev" });
  startLocal("local-c", { code: bindCode(carol), version: "0.3.11", web: "0.3.11", url: "https://hub.test:8443" });
  await waitFor("三台本机都连上", () => Number(sh(`docker logs ${N("hub")} 2>&1 | grep -c tunnel-up`)) >= 3);
  await waitFor("探针看到 alice 在线", () => probeEvents().some((e) => e.ev === "health-up"));

  say("\n## 隧道:穿过 nginx 的普通请求、上传、SSE、头部处理");
  checks("basic", alice, bob);
  say("\n## 隧道:中间层只放行 WebSocket 时的退路");
  say(`  local-c 日志:${sh(`docker logs ${N("local-c")} 2>&1 | grep -E 'dial-failed|fallback|connected' | head -3 | tr '\\n' ' '`)}`);
  checks("fallback", carol);

  say("\n## 版本对齐");
  checks("dev-missing", bob);
  hubCli("导入被改过的官方包应被拒", "import-web /fixtures/navi-web-tampered.tar.gz", "refused");
  hubCli("不加 --allow-unsigned 导入未签名的包应被拒", "import-web /fixtures/navi-web-0.3.11-unsigned.tar.gz", "refused");
  hubCli("导入开发版 --allow-unsigned", "import-web /fixtures/navi-web-dev.tar.gz --allow-unsigned", "ok");
  checks("dev-present", bob);

  const upgradeLocal = async (version) => {
    shq(`docker rm -f ${N("local-a")}`);
    startLocal("local-a", { version, web: version, lastOctet: 10 });
    await waitFor(`local-a 以 ${version} 连上`, () => exec("client", `node test/checks.mjs tunnel ${alice}`).includes(`"connected"`));
  };
  say("  alice 的本机升级到 0.3.12(发布地址上有):");
  await upgradeLocal("0.3.12");
  checks("upgrade-fetch", alice, "0.3.12", "/assets/index-0311.js");

  say("  dave 自己构建了前端,却沿用官方版本号 0.3.12(Hub 已有官方 0.3.12):");
  const before = Number(sh(`docker logs ${N("release")} 2>&1 | grep -c 'GET /v0.3.12/' || true`));
  startLocal("local-d", { code: bindCode(dave), version: "0.3.12", web: "0.3.12-custom" });
  checks("custom-same-version", dave);
  const after = Number(sh(`docker logs ${N("release")} 2>&1 | grep -c 'GET /v0.3.12/' || true`));
  say(`  ${after === before ? "✓" : "✗"} 指纹对不上时不再去发布地址反复下载  {"下载次数变化":${after - before}}`);
  if (after !== before) failures.push("自编译同版本号不应触发重复下载");

  say("  alice 的本机升级到 0.3.13(发布地址上没有,模拟连不上 GitHub):");
  await upgradeLocal("0.3.13");
  checks("fetch-fails", alice, "0.3.13");
  // 先摆一个上次导入中途失败留下的半成品(目录在、完整性标记不在),导入必须把它补成完整的一份。
  const hash13 = exec("hub", `node -e 'import("/opt/proto/web-store.mjs").then(m=>console.log(m.manifestForDir("/fixtures/web-0.3.13","0.3.13").webHash))'`);
  exec("hub", `mkdir -p /var/lib/navi/web/builds/${hash13}/files`);
  const imp = hubCli("管理员离线导入 0.3.13(scp 上来后;仓库里有上次中途失败的半成品)", "import-web /fixtures/navi-web-0.3.13.tar.gz", "ok");
  if (imp && JSON.parse(imp).already) fail("半成品被当成了已导入");
  checks("page-is", alice, "'Navi 0.3.13'");
  say(`  Hub 现有产物:${JSON.parse(exec("hub", "node hub.mjs list-web")).map((b) => `${b.version}${b.signed ? "" : "(未签名)"}`).join(", ")}`);

  say("\n## 解绑:撤销要作用到已经连着的隧道");
  const bobFp = JSON.parse(exec("hub", "node hub.mjs bindings")).find((b) => b.user === "bob").fp;
  hubCli("管理员在服务器上解绑 bob 的本机", `unbind ${bobFp}`, "ok");
  checks("revoked", bob);
  await waitFor("bob 的本机重连被拒", () => sh(`docker logs ${N("local-b")} 2>&1 | grep -c 'HTTP 401'`) !== "0", 15_000)
    .then(() => say("  ✓ bob 的本机再拨号被拒(401)"), () => fail("bob 的本机解绑后仍能重新连上"));

  say("\n## 隧道:断线、重启、切网、睡眠(心跳 15s,超时 10s;探针每 200ms 问一次 = 有人在用)");
  await sleep(3000);
  const aConn = connectsOf("local-a");
  const reload = await disruption("nginx reload(改配置的日常操作)", { start: () => exec("hub", "nginx -s reload"), holdMs: 3000 });
  const aDelta = connectsOf("local-a") - aConn;
  say(`    local-a 重连次数变化:${aDelta}(0 = 隧道没断)`);
  if (reload.down || aDelta !== 0) fail("nginx reload 不应断开隧道");
  await disruption("nginx 重启(stop 再 start)", { start: () => exec("hub", "nginx -s stop"), end: () => exec("hub", "nginx"), holdMs: 2000 });
  await disruption("Hub 进程重启(像 systemd Restart=always,1s 后拉起)", { start: () => exec("hub", "pkill -f 'hub.mjs serve'") });
  const cConn = connectsOf("local-c");
  const cIdleFrom = Date.now();
  await disruption("本机网络切换(断网 40s,回来时换了 IP)", {
    start: () => sh(`docker network disconnect ${NET} ${N("local-a")}`),
    end: () => sh(`docker network connect --ip ${ip(11)} ${NET} ${N("local-a")}`),
    holdMs: 40_000,
  });
  await disruption("本机网络闪断 5s(IP 不变)", {
    start: () => sh(`docker network disconnect ${NET} ${N("local-a")}`),
    end: () => sh(`docker network connect --ip ${ip(11)} ${NET} ${N("local-a")}`),
    holdMs: 5000,
  });
  await disruption("本机睡眠 60s 再唤醒(冻结进程 + 期间断网,对端的 FIN 收不到)", {
    start: () => { sh(`docker network disconnect ${NET} ${N("local-a")}`); sh(`docker pause ${N("local-a")}`); },
    end: () => { sh(`docker network connect --ip ${ip(12)} ${NET} ${N("local-a")}`); sh(`docker unpause ${N("local-a")}`); },
    holdMs: 60_000,
  });
  say(`  local-a 睡眠唤醒相关日志:${sh(`docker logs ${N("local-a")} 2>&1 | grep -E 'clock-jump|ping-timeout' | tail -3 | tr '\\n' ' '`)}`);
  const idleReconnects = connectsOf("local-c") - cConn;
  say(`\n## 空闲长连接:local-c 在 Hub 重启之后一直只有心跳(约 ${fmt(Date.now() - cIdleFrom)}),期间重连次数 = ${idleReconnects}`);
  if (idleReconnects !== 0) fail("空闲的隧道不应断开重连");

  say("\n## 没人在用时 Hub 多久发现本机掉线(只靠心跳,没有请求触发探测)");
  const carolId = JSON.parse(exec("hub", "node hub.mjs bindings")).find((b) => b.user === "carol").userId;
  const t0 = Date.now();
  sh(`docker network disconnect ${NET} ${N("local-c")}`);
  sh(`docker pause ${N("local-c")}`);
  try {
    const ms = await waitFor("Hub 判定 carol 离线", () =>
      sh(`docker logs --since ${Math.floor(t0 / 1000)} ${N("hub")} 2>&1 | grep '"tunnel-down"' | grep -c '${carolId}' || true`) !== "0", 40_000);
    say(`  ✓ ${fmt(ms)} 后判定离线(上限 = 心跳间隔 15s + 超时 10s)`);
    if (ms > 27_000) fail("空闲时判定离线超过 25 秒上限");
  } catch (e) {
    fail(e.message);
  }
}

async function run() {
  const keep = process.argv.includes("--keep");
  try {
    await main();
  } catch (e) {
    fail(`驱动出错:${e.stack}`);
  } finally {
    say(failures.length ? `\n结果:${failures.length} 项不过 —— ${failures.join(";")}` : "\n结果:全部通过");
    writeFileSync(join(HERE, "last-run.txt"), `${lines.join("\n")}\n`);
    if (!keep) cleanup();
    process.exitCode = failures.length ? 1 : 0;
  }
}

run();
