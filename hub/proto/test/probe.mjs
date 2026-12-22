// 常驻探针:以 alice 的身份每 200ms 经 nginx 问一次 /api/health,开着一条 SSE,每秒问一次 Hub
// 认为她在不在线。只在状态变化时打一行 JSON,测试驱动据此算「断了多久、多久发现、多久恢复」。
import { get, login, now, sse } from "./lib.mjs";

const out = (o) => console.log(JSON.stringify({ t: now(), ...o }));
const cookie = await login(process.env.PROBE_KEY);
out({ ev: "probe-start" });

let healthUp = null;
setInterval(async () => {
  let ok = false;
  let detail = "";
  try {
    const r = await get(cookie, "/api/health", { signal: AbortSignal.timeout(1500) });
    ok = r.ok;
    detail = ok ? (await r.json()).hubTunnel?.transport : `HTTP ${r.status}`;
  } catch (e) {
    detail = e.cause?.code ?? e.name;
  }
  if (ok !== healthUp) {
    healthUp = ok;
    out({ ev: ok ? "health-up" : "health-down", detail });
  }
}, 200);

let hubOnline = null;
setInterval(async () => {
  try {
    const s = await (await get(cookie, "/_hub/state", { signal: AbortSignal.timeout(1500) })).json();
    if (s.online !== hubOnline) {
      hubOnline = s.online;
      out({ ev: s.online ? "hub-online" : "hub-offline" });
    }
  } catch {}
}, 1000);

// SSE 像浏览器的 EventSource 一样:断了 1 秒后重连。记录断开、重开和超过 2.5 秒的空档。
function openSse() {
  let last = now();
  let first = true;
  const stop = sse(cookie, "/api/events?every=1000", () => {
    const t = now();
    if (first) { out({ ev: "sse-open" }); first = false; }
    else if (t - last > 2500) out({ ev: "sse-gap", ms: t - last });
    last = t;
  }, (why) => {
    out({ ev: "sse-drop", why });
    stop();
    setTimeout(openSse, 1000);
  });
}
openSse();
