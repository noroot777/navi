// 经 Hub 打开时前端的几样判断（docs/hub.md 3.2、5.4、5.5、第 8 节）：
//   · 页顶那一句：本机不在线怎么说（上次在线、版本）、账号不绑本机了；Hub 回的 503 怎么合进手里那份；
//   · 网址指不到名下的哪一台（6.7）：没说是哪台、说的那台不在名下各一句，Hub 回的 409 怎么合进来；
//   · 「绑定本机」卡：解绑只对页面指明的那台，说不清是哪一台时只列出来挑、没有解绑；
//   · 版本差：本机比 Hub 新要提示；比「Hub 往前数 10 个版本」还旧，只在数得出确实超过时才提示，dev 版不比；
//   · 本机给的地址当不可信输入：window.open / 终端链接只开 http(s)；正文图片只放同源、https、data:image、blob，
//     经 Hub 时 http 不放；
//   · 设置 → Hub 那一行状态：已连接（Hub 上没有这份前端时只写在这一句里）、正在连接（第几次、几秒后重试）、被拒、
//     连不上、关掉了；
//   · 身份判据：经 Hub 打开时工作台按自用答，`/hub` 不被工作台的地址规整改掉；
//   · 在线状态、终端开关、绑定记录那几处轮询的读（coalescedReader）：比刷新间隔慢的读照样采用，不被下一次刷新作废；
//     只有 invalidate 作废在路上的那次、读完再读；超时按失败算，不拖住排着的那次。
//
// 跑法：npm -w web run test:hub-view
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AuthState } from "@navi/shared";
import type { HubBindingView, HubConnectionView, HubPresence } from "@navi/shared/hub";
import { isViaHub } from "../src/auth/authContext.ts";
import { HubBoundMachines, selectedBinding } from "../src/hub/HubBoundMachines.tsx";
import { hubOfflineLine, hubVersionGap, presenceAfterMachineError, presenceAfterOffline, shortWhen } from "../src/hub/hubVersion.ts";
import { coalescedReader } from "../src/lib/coalescedReader.ts";
import { httpUrlOnly, imageSrcAllowed } from "../src/lib/safeUrl.ts";
import { spanLabel, tunnelSummary } from "../src/settings/hubConnectionText.ts";
import { normalizedWorkspaceUrl } from "../src/workspace/workspaceHistory.ts";

// ── 版本差（5.4）────────────────────────────────────────────────────────────
assert.equal(hubVersionGap("0.4.0", "0.4.0"), null);
assert.equal(hubVersionGap("0.4.0", "0.4.1"), "localNewer");
assert.equal(hubVersionGap("0.4.0", "0.5.0"), "localNewer");
assert.equal(hubVersionGap("0.4.12", "0.4.2"), null, "同一条线上差 10 版还在区间里");
assert.equal(hubVersionGap("0.4.13", "0.4.2"), "localTooOld", "差 11 版");
assert.equal(hubVersionGap("0.5.3", "0.4.30"), null, "跨了一条线、数不出差几版：不误报");
assert.equal(hubVersionGap("0.5.10", "0.4.30"), "localTooOld", "新线上已经发了 11 版，至少落后 11 版");
assert.equal(hubVersionGap("0.4.0", "dev+abc1234"), null, "自己构建的不比");
assert.equal(hubVersionGap(null, "0.4.0"), null);

// ── 页顶那一句（第 8 节）──────────────────────────────────────────────────────
const presence = (patch: Partial<HubPresence> = {}): HubPresence => ({
  bound: true, pick: "ok", machine: { id: "aaaa1111", name: "公司的 Mac" }, online: true, version: "0.4.0", webHash: "a".repeat(64), lastSeen: null, transport: "upgrade",
  since: null, webOnHub: true, hubVersion: "0.4.0", ...patch,
});
assert.equal(hubOfflineLine(presence()), null, "在线不说");
assert.equal(hubOfflineLine(null), null);
const seen = "2026-12-21T08:07:00.000Z";
assert.equal(hubOfflineLine(presence({ online: false, lastSeen: seen })), `你的 Navi 不在线，上次在线是 ${shortWhen(seen)}（版本 0.4.0）。在自己电脑上打开 Navi，它会自动连回来`);
assert.equal(hubOfflineLine(presence({ online: false, lastSeen: null })), "你的 Navi 不在线。在自己电脑上打开 Navi，它会自动连回来");
assert.equal(hubOfflineLine(presence({ online: false, bound: false })), "这个账号已经不绑本机了");
assert.equal(hubOfflineLine(presence({ online: false, pick: "unknown", machine: null })), "这台电脑已经不在你的账号名下");
assert.equal(hubOfflineLine(presence({ online: false, pick: "unspecified", machine: null })), "你绑了几台电脑，这个网址没说是哪一台");
assert.match(shortWhen(seen) ?? "", /^\d\d-\d\d \d\d:\d\d$/);
assert.equal(shortWhen("not a date"), null);

// Hub 回的 503 合进来：改成不在线、带上上次在线；已经是这样的不再改（也就不再问）；别的 503 不认。
const dropped = presenceAfterOffline(presence(), { hubOffline: true, bound: true, lastSeen: { at: seen, version: "0.3.9" } });
assert.deepEqual([dropped?.online, dropped?.lastSeen, dropped?.version], [false, seen, "0.3.9"]);
assert.equal(presenceAfterOffline(dropped, { hubOffline: true, bound: true, lastSeen: null }), null, "已经是不在线了");
assert.equal(presenceAfterOffline(dropped, { hubOffline: true, bound: false, lastSeen: null })?.bound, false, "不在线时被解绑了，要改");
assert.equal(presenceAfterOffline(presence(), { error: "服务冻着" } as never), null, "不是 Hub 的离线答复");
assert.equal(presenceAfterOffline(null, { hubOffline: true, bound: true, lastSeen: null }), null, "不是经 Hub 打开的");

// Hub 回的 409（挑不出是哪一台）：页面开着时那台被解绑就是这样。
const gone = presenceAfterMachineError(presence(), { error: "x", hubMachine: "unknown" });
assert.deepEqual([gone?.bound, gone?.pick, gone?.machine, gone?.online], [true, "unknown", null, false]);
assert.equal(presenceAfterMachineError(gone, { error: "x", hubMachine: "unknown" }), null, "已经是这样了");
assert.equal(presenceAfterMachineError(presence(), { error: "任务正在跑" }), null, "本机自己回的 409");
assert.equal(presenceAfterMachineError(null, { error: "x", hubMachine: "unknown" }), null);

// ── 本机给的地址（3.2）──────────────────────────────────────────────────────────
const base = "https://hub.example.com/?task=1";
assert.equal(httpUrlOnly("https://a.example.com/x", base), "https://a.example.com/x");
assert.equal(httpUrlOnly("http://127.0.0.1:5173/", base), "http://127.0.0.1:5173/");
assert.equal(httpUrlOnly("javascript:alert(1)", base), null);
assert.equal(httpUrlOnly("JaVaScRiPt:alert(1)", base), null);
assert.equal(httpUrlOnly("data:text/html,<script>1</script>", base), null);
assert.equal(httpUrlOnly("vbscript:x", base), null);
assert.equal(httpUrlOnly("http://[bad", base), null);

assert.equal(imageSrcAllowed("/api/uploads/a.png", { viaHub: true, base }), true, "同源");
assert.equal(imageSrcAllowed("https://img.example.com/a.png", { viaHub: true, base }), true);
assert.equal(imageSrcAllowed("data:image/png;base64,AAAA", { viaHub: true, base }), true);
assert.equal(imageSrcAllowed("blob:https://hub.example.com/1", { viaHub: true, base }), true);
assert.equal(imageSrcAllowed("http://tracker.example.com/a.png", { viaHub: true, base }), false, "经 Hub 时明文 http 不放");
assert.equal(imageSrcAllowed("http://tracker.example.com/a.png", { viaHub: false, base: "http://127.0.0.1:4317/" }), true, "本机直连照旧");
assert.equal(imageSrcAllowed("javascript:alert(1)", { viaHub: false, base }), false);
assert.equal(imageSrcAllowed("data:text/html,x", { viaHub: false, base }), false);
assert.equal(imageSrcAllowed("file:///Users/a/shot.png", { viaHub: false, base }), false);

// ── 设置 → Hub 那一行（5.5、第 8 节）────────────────────────────────────────────
const now = Date.parse("2026-12-22T10:00:00Z");
const view = (patch: { enabled?: boolean; tunnel?: Partial<HubConnectionView["tunnel"]>; web?: Partial<HubConnectionView["web"]> }) => ({
  enabled: patch.enabled ?? true,
  tunnel: { state: "connected", transport: "upgrade", since: "2026-12-22T09:57:00Z", lastError: null, errorKind: null, attempt: 0, nextRetryAt: null, lastDisconnect: null, ...patch.tunnel },
  web: { version: "dev+abc1234", webHash: "f".repeat(64), webOnHub: true, exportName: null, importCommand: null, ...patch.web },
}) as Pick<HubConnectionView, "enabled" | "tunnel" | "web">;

let summary = tunnelSummary(view({}), now);
assert.deepEqual([summary.tone, summary.text, summary.detail], ["green", "已连接", ["经 Upgrade 通道 · 已连 3 分钟"]]);
summary = tunnelSummary(view({ web: { webOnHub: false } }), now);
assert.equal(summary.text, `已连接 · Hub 上还没有这份前端（dev+abc1234 · ${"f".repeat(12)}）`);
assert.equal(summary.tone, "amber");
assert.equal(tunnelSummary(view({ web: { webOnHub: null } }), now).text, "已连接", "Hub 还没说过：不猜");
summary = tunnelSummary(view({ tunnel: { state: "connecting", attempt: 3, nextRetryAt: "2026-12-22T10:00:04.200Z", lastError: "域名解析不出来" } }), now);
assert.deepEqual([summary.text, summary.detail], ["正在连接（第 3 次，5 秒后重试）", ["域名解析不出来"]]);
summary = tunnelSummary(view({ tunnel: { state: "connecting", attempt: 0, lastDisconnect: { at: "2026-12-22T09:59:00Z", why: "心跳超时" } } }), now);
assert.deepEqual([summary.text, summary.detail], ["正在连接", ["上次断开：心跳超时"]]);
summary = tunnelSummary(view({ tunnel: { state: "refused", lastError: "这台机器没有绑定到任何启用中的账号" } }), now);
assert.deepEqual([summary.tone, summary.text, summary.detail], ["red", "被 Hub 拒绝", ["这台机器没有绑定到任何启用中的账号"]]);
summary = tunnelSummary(view({ tunnel: { state: "error", lastError: "证书不受信（SELF_SIGNED_CERT_IN_CHAIN）", errorKind: "cert" } }), now);
assert.deepEqual([summary.tone, summary.text, summary.detail], ["red", "证书不受信", ["证书不受信（SELF_SIGNED_CERT_IN_CHAIN）"]], "证书问题标题就说证书不受信，不笼统说连不上");
summary = tunnelSummary(view({ tunnel: { state: "error", lastError: "代理 http://proxy.corp:8080 要求认证", errorKind: "proxy" } }), now);
assert.equal(summary.text, "代理不通");
summary = tunnelSummary(view({ tunnel: { state: "error", lastError: "连不上 Hub（对方拒绝连接）", errorKind: "network" } }), now);
assert.equal(summary.text, "连不上");
summary = tunnelSummary(view({ tunnel: { state: "connecting", attempt: 4, nextRetryAt: null, lastError: "证书不受信（UNABLE_TO_GET_ISSUER_CERT_LOCALLY）", errorKind: "cert" } }), now);
assert.deepEqual([summary.tone, summary.text], ["red", "证书不受信（正在重试，第 4 次）"], "重拨的那几秒里标题也不退回「正在连接」");
summary = tunnelSummary(view({ enabled: false, tunnel: { state: "off" } }), now);
assert.deepEqual([summary.text, summary.detail], ["已断开", []], "关掉了：开关那一行已经说了，这里不再重复");
summary = tunnelSummary(view({ tunnel: { transport: "ws", since: "2026-12-20T09:00:00Z" } }), now);
assert.equal(summary.detail[0], "经 WebSocket · 已连 2 天");
assert.equal(spanLabel("2026-12-22T09:59:50Z", now), "不到 1 分钟");
assert.equal(spanLabel("2026-12-22T07:00:00Z", now), "3 小时");
assert.equal(spanLabel(null, now), null);

// ── 「绑定本机」卡上绑着的电脑（6.7）──────────────────────────────────────────────
const bound = (fingerprint: string, machineName: string): HubBindingView => ({
  userId: "u1", userName: "张三", fingerprint, shortFingerprint: fingerprint.slice(0, 4).toUpperCase(), machineName, boundAt: "2026-12-20T00:00:00Z", lastSeenAt: null, lastVersion: null,
});
const two = [bound("aaaa1111ffff", "公司 Mac"), bound("bbbb2222ffff", "家里 PC")];
const boundRows = (bindings: HubBindingView[], machine: string | null) =>
  renderToStaticMarkup(createElement(HubBoundMachines, { bindings, machine, online: false, busy: false, onUnbind: () => {} }));
assert.equal(selectedBinding(two, "bbbb2222"), two[1]);
const onHouse = boundRows(two, "bbbb2222");
assert.ok(onHouse.includes("家里 PC") && !onHouse.includes("公司 Mac") && onHouse.includes("解绑"), onHouse);
for (const machine of [null, "", "cccc3333"]) {
  assert.equal(selectedBinding(two, machine), null, "不拿头一台顶上");
  const choose = boundRows(two, machine);
  assert.ok(!choose.includes("解绑"), choose);
  assert.ok(choose.includes('href="/hub?machine=aaaa1111"') && choose.includes('href="/hub?machine=bbbb2222"'), choose);
}
assert.ok(!boundRows([two[0]!], "bbbb2222").includes("解绑"), "指明的那台刚解掉：剩下的那台不顶上来");
assert.equal(boundRows([], null), "");

// ── 身份判据 ────────────────────────────────────────────────────────────────
const state = (patch: Partial<AuthState>): AuthState => ({
  mode: "multi", workplace: "local", needsSetup: false, needsAccessKey: false, user: null, rootDir: null, homeDir: null,
  needsOnboarding: false, localOnly: false, desktopApp: false, ...patch,
});
assert.equal(isViaHub(state({})), true);
assert.equal(isViaHub(state({ workplace: "server" })), false, "在服务器上干活的多人实例");
assert.equal(isViaHub(state({ mode: "single", workplace: "server" })), false);
assert.equal(normalizedWorkspaceUrl("/hub", "", ""), null, "Hub 自己那几页不被改成 /");
assert.equal(normalizedWorkspaceUrl("/hub/", "", ""), null);
assert.equal(normalizedWorkspaceUrl("/hubs", "", ""), "/");

// ── 轮询的读（coalescedReader）────────────────────────────────────────────────
(globalThis as { window?: unknown }).window ??= globalThis;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 一个可以一次次放行的读：每次 read 返回一个等着 release 的 promise。 */
function gatedReads() {
  const pending: { resolve: (value: string) => void; reject: (error: Error) => void }[] = [];
  return {
    read: () => new Promise<string>((resolve, reject) => { pending.push({ resolve, reject }); }),
    started: () => pending.length,
    release: (index: number, value: string) => pending[index]!.resolve(value),
    fail: (index: number) => pending[index]!.reject(new Error("断了")),
  };
}

async function readerCases(): Promise<void> {
  {
    // 慢读：读在路上时又来了两次刷新信号（定时器），它回来照样采用，然后只补读一次。
    const gate = gatedReads();
    const applied: string[] = [];
    const reader = coalescedReader(gate.read, (value) => applied.push(value), { timeoutMs: 1_000 });
    reader.reload();
    reader.reload();
    reader.reload();
    assert.equal(gate.started(), 1, "同一时刻只有一次读在路上");
    gate.release(0, "offline");
    await sleep(10);
    assert.deepEqual(applied, ["offline"], "刷新信号不作废在路上的读：慢的答复照样落下");
    assert.equal(gate.started(), 2, "排着的刷新合成一次「读完再读」");
    gate.release(1, "offline");
    await sleep(10);
    assert.equal(gate.started(), 2);
    reader.close();
  }
  {
    // invalidate：在路上那次读回来不落，自动再读一次，落的是新那次。
    const gate = gatedReads();
    const applied: string[] = [];
    const reader = coalescedReader(gate.read, (value) => applied.push(value), { timeoutMs: 1_000 });
    reader.reload();
    reader.invalidate();
    reader.reload();
    gate.release(0, "before-write");
    await sleep(10);
    assert.deepEqual(applied, [], "写之前发出的读不落");
    assert.equal(gate.started(), 2);
    gate.release(1, "after-write");
    await sleep(10);
    assert.deepEqual(applied, ["after-write"]);
    reader.close();
  }
  {
    // 读失败也消化排着的那次（事件流断开又连回时那一问不丢）。
    const gate = gatedReads();
    const applied: string[] = [];
    const reader = coalescedReader(gate.read, (value) => applied.push(value), { timeoutMs: 1_000 });
    reader.reload();
    reader.invalidate();
    reader.reload();
    gate.fail(0);
    await sleep(10);
    assert.equal(gate.started(), 2, "失败了照样补读排着的那次");
    gate.release(1, "online");
    await sleep(10);
    assert.deepEqual(applied, ["online"]);
    reader.close();
  }
  {
    // 超时：挂住不回的读按失败算，排着的那次照常起；迟到的答复不落。超时可以调长（比刷新间隔长）。
    const gate = gatedReads();
    const applied: string[] = [];
    const reader = coalescedReader(gate.read, (value) => applied.push(value), { timeoutMs: 40 });
    reader.reload();
    reader.reload();
    // 第二次读一发出就放行：它自己也只有 40ms，按固定时长等会撞上它的超时。
    for (let waited = 0; gate.started() < 2 && waited < 2_000; waited += 5) await sleep(5);
    assert.equal(gate.started(), 2, "超时后排着的那次照常起");
    gate.release(0, "late");
    gate.release(1, "fresh");
    await sleep(10);
    assert.deepEqual(applied, ["fresh"], "超时那次迟到的答复不落");
    reader.close();
  }
}

void readerCases().then(() => {
  console.log("✓ hub-view：页顶不在线/版本差、503 合并、本机地址过滤、设置 → Hub 的状态句、经 Hub 的身份判据、轮询的读");
}, (error: unknown) => {
  console.error(error);
  process.exit(1);
});
