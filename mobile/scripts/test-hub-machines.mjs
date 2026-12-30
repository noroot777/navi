// 手机经 Hub、名下有好几台电脑（docs/hub.md 6.5、6.7）。跑：cd mobile && npm run test:hub-machines
// 拿一台假 Hub（答复的形状同 server/src/hub/machine-pick.ts）跑真的请求出口、代次和选机器那几份代码，钉住：
//   · 一台：直接用，编号照带，离线那一句不点名；
//   · 多台：没选之前一条业务请求都不发；选过就记住，下次打开接着用；
//   · 切换：每个请求（带参数的、带 # 的也算）都带新编号；旧那台还在途的成功、失败、离线都作废；
//   · 当前这台离线：点名说是哪台；列表照样拉得到，能切到在线的那台；
//   · 当前这台被解绑（列表里没了、或请求先撞上 409）：清掉它的东西、说出名字、停下来等人选，剩一台也不自己换；
//   · 旧版本留下的连接（没有编号）：不用重新登录，一台直接用、多台让人选；
//   · 列表、缓存、草稿各归各的那台：切走留下、切回来还在，不出现在另一台上；
//   · 发成了只扔发出去的那一版草稿，应答来之前又改过的留着；
//   · 第一期的 Hub 没有名单、也不核对编号：停下来说要升级，一条业务请求都不发，升级好了自己接上；用着用着退回去也一样；
//   · 问不到名单时停住并说原因，不猜；
//   · 还不知道是哪台之前，属于某一台的页面都不挂；
//   · 直连本机：地址一个字都不变，也不去问列表。
process.env.TZ = "Asia/Shanghai";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { HubMachineError, HubOfflineError, hubMachineProblemOf, hubOfflineText } from "../src/lib/connection.ts";
import { fetchCliCapability, peekCliCapability } from "../src/lib/cliCapability.ts";
import { clearDrafts, draftKey, draftScope, holdDraft, readDraft, subscribeDrafts, writeDraft } from "../src/lib/drafts.ts";
import { claim, connectionCache, holdConnection, issueTicket, nextEpoch, StaleConnectionError } from "../src/lib/freshness.ts";
import { machineLabel, machineSeenText, parseMachineRecord } from "../src/lib/machines.ts";
import { createMachineSession } from "../src/lib/machineSession.ts";
import { ApiError, createCall } from "../src/lib/request.ts";
import { STORED_KEYS } from "../src/lib/storedKeys.ts";

const row = (id, name, more = {}) => ({
  id, name, fingerprint: id.repeat(8), shortFingerprint: id, online: true,
  lastSeenAt: "2026-12-21T08:07:00.000Z", version: "0.3.12", boundAt: "2026-12-01T00:00:00.000Z", ...more,
});
const MAC = row("aaaa1111", "书房 Mac");
const WIN = row("bbbb2222", "台式机");
const settle = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** 一台假 Hub + 一部手机。`phone.reopen()` 是杀掉 app 再打开：内存没了，存下的还在。 */
function world({ machines = [], viaHub = true, stored = null, oldHub = false } = {}) {
  const hub = { machines, oldHub, seen: [], hold: null, denied: false };
  const blank = { machine: null, machines: null, choosing: undefined, machinesProblem: null };
  const phone = { state: { ...blank, tasks: [], offline: null }, stored, resets: 0 };

  const answer = (url) => {
    const { pathname, searchParams } = new URL(url);
    const id = searchParams.get("machine");
    if (viaHub && hub.denied) return { status: 401, body: { error: "请先登录" } };
    if (viaHub && pathname === "/api/hub/machines") {
      return hub.oldHub ? { status: 404, body: { error: "not found" } } : { status: 200, body: hub.machines };
    }
    if (viaHub && hub.oldHub) {
      // 旧 Hub 不认编号：带什么都转给名下那一台。
      return { status: 200, body: [{ id: `t-${hub.machines[0].id}` }] };
    }
    if (!viaHub) return { status: 200, body: [{ id: "t-direct" }] };
    if (!hub.machines.length) return { status: 503, body: { error: "", hubOffline: true, bound: false, lastSeen: null } };
    if (id === null && hub.machines.length > 1) return { status: 409, body: { error: "刷新页面，选一台再继续", hubMachine: "unspecified" } };
    const m = id === null ? hub.machines[0] : hub.machines.find((x) => x.id === id);
    if (!m) return { status: 409, body: { error: "网址里指的这台电脑……", hubMachine: "unknown" } };
    if (!m.online) return { status: 503, body: { error: "", hubOffline: true, bound: true, lastSeen: { at: m.lastSeenAt, version: m.version } } };
    return { status: 200, body: [{ id: `t-${m.id}` }] };
  };
  const wire = {
    // 答案在发出时就定了（那一台那一刻的事实），`hub.hold` 时正文扣着不给，放行由测试决定。
    fetch: async (url) => {
      hub.seen.push(url.replace("https://hub.test", ""));
      const { status, body } = answer(url);
      const gate = hub.hold;
      return { status, ok: status < 300, text: async () => { await gate; return JSON.stringify(body); } };
    },
    base: () => "https://hub.test",
    authHeader: () => ({ authorization: "Bearer 旧连接存下的 key" }),
    onHubOffline: (body) => { phone.state.offline = body; },
  };
  const boot = () => {
    phone.state = { ...blank, tasks: [], offline: null };
    const session = createMachineSession({
      viaHub: () => viaHub,
      get: () => phone.state,
      set: (next) => { Object.assign(phone.state, next); },
      lists: () => ({ tasks: phone.state.tasks }),
      reset: (next, lists) => { phone.resets += 1; phone.state = { ...blank, tasks: [], offline: null, ...next, ...lists }; },
      remembered: () => phone.stored,
      remember: (m) => { phone.stored = { id: m.id, name: m.name }; },
    });
    const deps = { ...wire, machineId: session.requestId, machineName: session.spokenName, onMachineProblem: session.problem };
    phone.session = session;
    phone.call = createCall(deps);
    const askHub = createCall({ ...deps, machineId: () => null });
    // 同 data.ts 的 pullAll：整轮一张票，写之前核对。
    phone.refresh = () => session.refresh(() => askHub("/hub/machines"), async () => {
      const ticket = issueTicket();
      const tasks = await phone.call("/tasks");
      if (!claim("list", ticket)) return;
      phone.state.tasks = tasks.map((t) => t.id);
      if (claim("hub", ticket)) phone.state.offline = null;
    });
    session.restore();
  };
  phone.reopen = () => { nextEpoch(); hub.seen = []; boot(); };
  boot();
  /** 从现在起扣住所有应答，返回放行。 */
  hub.holdReplies = () => {
    let release;
    hub.hold = new Promise((resolve) => { release = resolve; });
    return () => { hub.hold = null; release(); };
  };
  return { hub, phone, business: () => hub.seen.filter((u) => !u.startsWith("/api/hub/")) };
}

// —— 一台 ——
{
  const { hub, phone, business } = world({ machines: [MAC] });
  await phone.refresh();
  assert.deepEqual(phone.state.tasks, ["t-aaaa1111"]);
  assert.equal(phone.session.known(), true);
  assert.equal(phone.state.choosing, undefined, "只有一台：不用选");
  assert.equal(phone.session.spokenName(), null, "只有一台：界面不提名字");
  assert.deepEqual(business(), ["/api/tasks?machine=aaaa1111"], "编号照带");
  assert.equal(phone.resets, 0, "头一次定下来不算换连接，开着的页面不受影响");
  hub.machines = [{ ...MAC, online: false }];
  const { error } = await settle(phone.refresh());
  assert.ok(error instanceof HubOfflineError);
  assert.match(error.message, /^你的 Navi 不在线，上次在线是 12-21 16:07（版本 0\.3\.12）/, "只有一台时那一句和以前一样");
  // 名下多出第二台：正在看的不动，只是从此有得选、说话要点名。
  hub.machines = [MAC, WIN];
  await phone.refresh();
  assert.equal(phone.state.machine.id, MAC.id);
  assert.equal(phone.session.spokenName(), "书房 Mac");
  assert.equal(phone.resets, 0);
}

// —— 多台：先选，选过记住 ——
{
  const { hub, phone, business } = world({ machines: [MAC, WIN] });
  assert.equal(phone.session.known(), false, "刚打开、名单没回来：页面先不挂");
  await phone.refresh();
  assert.equal(phone.session.known(), false, "等人选也一样");
  assert.equal(phone.state.choosing, null, "等人选，没有「刚才那台」");
  assert.equal(phone.state.machines.length, 2);
  assert.deepEqual(business(), [], "没选之前一条业务请求都不发");
  const { error } = await settle(phone.call("/tasks", { method: "POST" }));
  assert.ok(error instanceof HubMachineError);
  assert.deepEqual(business(), [], "页面里别处发的也拦住");

  phone.session.use(WIN);
  await phone.refresh();
  assert.deepEqual(phone.state.tasks, ["t-bbbb2222"]);
  assert.deepEqual(phone.stored, { id: WIN.id, name: WIN.name });

  phone.reopen();
  assert.equal(phone.session.known(), false, "再打开：先问到名单");
  await phone.refresh();
  assert.equal(phone.state.machine.id, WIN.id, "还是上次那台，不用再选");
  assert.ok(business().length && business().every((u) => u.endsWith("machine=bbbb2222")));

  // 改名：跟着变，不算换连接；重名时靠编号分清。
  const before = phone.resets;
  hub.machines = [MAC, { ...WIN, name: "书房 Mac" }];
  await phone.refresh();
  assert.equal(phone.stored.name, "书房 Mac");
  assert.equal(phone.session.spokenName(), "书房 Mac · bbbb2222");
  assert.equal(phone.resets, before);
}

// —— 切换：编号换掉，旧那台在途的作废 ——
{
  const { hub, phone } = world({ machines: [MAC, WIN], stored: { id: MAC.id, name: MAC.name } });
  await phone.refresh();
  for (const [path, sent] of [
    ["/tasks/t1/skills?agentType=claude", "/api/tasks/t1/skills?agentType=claude&machine=aaaa1111"],
    ["/x?machine=bbbb2222&a=1#h", "/api/x?a=1&machine=aaaa1111#h"],
  ]) {
    await phone.call(path);
    assert.equal(hub.seen.at(-1), sent);
  }

  let release = hub.holdReplies();
  const round = settle(phone.refresh());
  const post = settle(phone.call("/tasks/t1/reply", { method: "POST" }));
  await tick();
  phone.session.use(WIN);
  assert.deepEqual(phone.state.tasks, [], "切过去当场不留旧那台的列表");
  release();
  assert.ok((await round).error instanceof StaleConnectionError);
  const { error } = await post;
  assert.ok(error instanceof StaleConnectionError && error.delivered, "作废，但知道旧那台收下了");
  assert.deepEqual(phone.state.tasks, [], "旧那台的结果没写进来");
  await phone.refresh();
  assert.deepEqual(phone.state.tasks, ["t-bbbb2222"]);

  // 旧那台的「不在线」同样不点亮新这台的横幅；旧那台的「对不上」也不把人赶去重选。
  for (const machines of [[MAC, { ...WIN, online: false }], [MAC]]) {
    hub.machines = machines;
    release = hub.holdReplies();
    const late = settle(phone.call("/tasks"));
    await tick();
    hub.machines = [MAC, WIN];
    phone.session.use(MAC);
    release();
    assert.ok((await late).error instanceof StaleConnectionError);
    assert.equal(phone.state.offline, null);
    assert.equal(phone.state.choosing, undefined);
    assert.equal(phone.state.machine.id, MAC.id);
    phone.session.use(WIN);
  }

  // 切换之前发出的列表也不能把刚选的改回去。
  hub.machines = [MAC];
  release = hub.holdReplies();
  const oldList = settle(phone.refresh());
  await tick();
  hub.machines = [MAC, WIN];
  phone.session.use(MAC);
  phone.session.use(WIN);
  release();
  await oldList;
  assert.equal(phone.state.machine.id, WIN.id);
  assert.equal(phone.state.choosing, undefined);
}

// —— 当前这台离线：点名，另一台在线能切过去 ——
{
  const { hub, phone } = world({ machines: [{ ...MAC, online: false }, WIN], stored: { id: MAC.id, name: MAC.name } });
  await settle(phone.refresh());
  const { error } = await settle(phone.refresh());
  assert.ok(error instanceof HubOfflineError);
  assert.match(error.message, /^「书房 Mac」不在线，上次在线是 12-21 16:07/);
  assert.equal(phone.state.offline.bound, true);
  assert.equal(phone.state.choosing, undefined, "离线不等于解绑：还在这台上，由人决定换不换");
  assert.deepEqual(phone.state.machines.filter((m) => m.online).map((m) => m.id), [WIN.id], "列表照样拉得到");
  phone.session.use(WIN);
  assert.equal(phone.state.offline, null, "切走之后不再说那台不在线");
  await phone.refresh();
  assert.deepEqual(phone.state.tasks, ["t-bbbb2222"]);
  hub.machines = [MAC, WIN];
}

// —— 当前这台被解绑 ——
for (const how of ["list", "409"]) {
  const { hub, phone, business } = world({ machines: [MAC, WIN], stored: { id: MAC.id, name: MAC.name } });
  await phone.refresh();
  hub.machines = [WIN];
  if (how === "list") await settle(phone.refresh());
  else {
    const { error } = await settle(phone.call("/tasks/t1/reply", { method: "POST" }));
    assert.ok(error instanceof HubMachineError);
    assert.match(error.message, /已经从你的账号解绑/);
    assert.doesNotMatch(error.message, /网址|刷新页面/, "不照搬 Hub 说给网页的那句");
  }
  assert.equal(phone.state.machine, null, how);
  assert.equal(phone.state.choosing, "书房 Mac", "说得出是哪台没了");
  assert.deepEqual(phone.state.tasks, [], "它的列表清掉");
  assert.deepEqual(phone.state.machines.map((m) => m.id), [WIN.id]);
  const sent = business().length;
  await phone.refresh();
  assert.equal(phone.state.choosing, "书房 Mac", "剩一台也不自己换过去");
  assert.equal(business().length, sent, "没选之前不发");
  phone.reopen();
  await settle(phone.refresh());
  assert.equal(phone.state.choosing, "书房 Mac", "关掉再打开，仍然说得出");
  phone.session.use(WIN);
  await phone.refresh();
  assert.deepEqual(phone.state.tasks, ["t-bbbb2222"]);

  // 一台都不剩：也停在这里，绑上新的一台后由人选。
  hub.machines = [];
  await settle(phone.refresh());
  assert.equal(phone.state.choosing, "台式机");
  assert.deepEqual(phone.state.machines, []);
}

// —— 列表各归各的那台 ——
{
  const { hub, phone } = world({ machines: [MAC, WIN], stored: { id: MAC.id, name: MAC.name } });
  await phone.refresh();
  phone.session.use(WIN);
  assert.deepEqual(phone.state.tasks, [], "头一次去：空的，不借另一台的");
  await phone.refresh();
  phone.session.use(MAC);
  assert.deepEqual(phone.state.tasks, ["t-aaaa1111"], "切回来先画出它自己上次的");
  hub.machines = [WIN];
  await settle(phone.refresh());
  phone.session.use(WIN);
  assert.deepEqual(phone.state.tasks, ["t-bbbb2222"]);
  hub.machines = [MAC, WIN];
  phone.session.use(MAC);
  assert.deepEqual(phone.state.tasks, [], "解绑过的那台不留旧列表");
  phone.session.forget();
  phone.session.use(WIN);
  assert.deepEqual(phone.state.tasks, [], "换了 Hub 或 key：上一个账号留下的都扔掉");
}

// —— 缓存、分几步走的操作 ——
{
  const cache = connectionCache();
  cache.set("claude|p1", ["技能"]);
  const here = holdConnection();
  assert.ok(here());
  let answer;
  const old = fetchCliCapability("codex", () => new Promise((resolve) => { answer = resolve; }));
  nextEpoch();
  assert.equal(cache.size, 0, "换了电脑：装了哪些技能、能跑哪些模型重新问");
  assert.ok(!here(), "后半截停下，不落到另一台上");
  // 旧那台的回答晚到：不写进新这台的缓存，也不把新这台在问的那一格收掉。
  let calls = 0;
  let fresh;
  const ask = () => fetchCliCapability("codex", () => { calls += 1; return new Promise((resolve) => { fresh = resolve; }); });
  const now1 = ask();
  answer([{ type: "codex", models: ["旧那台的"] }]);
  await old;
  assert.equal(peekCliCapability("codex"), undefined);
  const now2 = ask();
  assert.equal(calls, 1, "还在问的那一发照样合并");
  fresh([{ type: "codex", models: ["新这台的"] }]);
  await Promise.all([now1, now2]);
  assert.deepEqual(peekCliCapability("codex").models, ["新这台的"]);
}

// —— 草稿 ——
{
  const mac = draftScope("https://hub.test", MAC.id);
  const win = draftScope("https://hub.test", WIN.id);
  const direct = draftScope("http://192.168.1.5:4317", null);
  let told = 0;
  const off = subscribeDrafts(() => { told += 1; });
  writeDraft(draftKey(mac, "reply", "t1"), "写了一半");
  writeDraft(draftKey(mac, "new-task", ""), { body: "新任务", projectId: "p1" });
  for (const scope of [win, direct]) {
    assert.equal(readDraft(draftKey(scope, "reply", "t1")), undefined);
    assert.equal(readDraft(draftKey(scope, "new-task", "")), undefined);
  }
  nextEpoch();
  assert.equal(readDraft(draftKey(mac, "reply", "t1")), "写了一半", "换了电脑，草稿留在原处");
  writeDraft(draftKey(mac, "reply", "t1"), "");
  assert.equal(readDraft(draftKey(mac, "reply", "t1")), undefined, "清空就是没有");
  assert.equal(told, 3);
  off();
  writeDraft(draftKey(mac, "reply", "t1"), "写了一半");
  clearDrafts();
  assert.equal(readDraft(draftKey(mac, "reply", "t1")), undefined, "自己断开以后，下一个连进来的可能是别人");

  // 应答晚到：只扔发出去的那一版。改过再改回一样的字也算新写的。
  const key = draftKey(mac, "new-task", "");
  let dropSent = holdDraft(key);
  dropSent();
  assert.equal(readDraft(key), undefined, "没再动过：发成就扔");
  for (const later of ["后来新写的", "发出去的"]) {
    writeDraft(key, "发出去的");
    dropSent = holdDraft(key);
    writeDraft(key, "");
    writeDraft(key, later);
    dropSent();
    assert.equal(readDraft(key), later);
  }
  writeDraft(key, "");
  dropSent = holdDraft(key);
  writeDraft(key, "发的时候还空着，后来才写");
  dropSent();
  assert.equal(readDraft(key), "发的时候还空着，后来才写");
}

// —— 旧连接升级：只有地址、key、连法，没有编号 ——
{
  const one = world({ machines: [MAC] });
  await one.phone.refresh();
  assert.deepEqual(one.phone.state.tasks, ["t-aaaa1111"], "一台：直接接着用");
  assert.deepEqual(one.phone.stored, { id: MAC.id, name: MAC.name }, "从此记住编号");

  const none = world({ machines: [] });
  await none.phone.refresh();
  assert.equal(none.phone.state.choosing, null, "还没绑过：由选电脑那一页说去哪绑");
  none.hub.machines = [MAC];
  await none.phone.refresh();
  assert.equal(none.phone.state.machine.id, MAC.id, "绑上第一台就自己接上");

}

// —— 第一期的 Hub：没有名单，也不核对编号 ——
{
  const { hub, phone, business } = world({ machines: [MAC], oldHub: true });
  const { error } = await settle(phone.refresh());
  assert.match(error.message, /^这台 Hub 的版本太旧.*升级/);
  assert.equal(phone.state.machinesProblem, error.message);
  // 中途改绑到另一台：旧 Hub 不看编号就转给它，所以写操作一条都不能出门。
  hub.machines = [WIN];
  for (const path of ["/tasks", "/projects", "/tasks/t1/reply"]) {
    assert.ok((await settle(phone.call(path, { method: "POST" }))).error instanceof HubMachineError);
  }
  assert.deepEqual(business(), []);
  assert.equal(phone.session.known(), false, "属于某一台的页面也不挂");
  // 升级好了自己接上，不用重新登录。
  hub.oldHub = false;
  await phone.refresh();
  assert.equal(phone.state.machinesProblem, null);
  assert.deepEqual(phone.state.tasks, ["t-bbbb2222"]);
}
{
  // 记着上次那台、Hub 却没有名单（退回了旧版本）：同样停住，不凭记着的编号往外发。
  const { hub, phone, business } = world({ machines: [MAC], oldHub: true, stored: { id: MAC.id, name: MAC.name } });
  await settle(phone.refresh());
  assert.deepEqual(business(), []);
  assert.match(phone.state.machinesProblem, /版本太旧/);
  hub.oldHub = false;
  await phone.refresh();
  assert.equal(phone.state.machine.id, MAC.id);
}
for (const [why, change] of [["版本太旧", (hub) => { hub.oldHub = true; }], ["key 不能用了", (hub) => { hub.denied = true; }]]) {
  // 用着用着 Hub 退回旧版本，或者 key 作废：收掉这一代，说原因；好了还接着看那台，中间解绑了也说得出是哪台。
  for (const bound of [[MAC, WIN], [WIN]]) {
    const { hub, phone, business } = world({ machines: [MAC, WIN], stored: { id: MAC.id, name: MAC.name } });
    await phone.refresh();
    change(hub);
    await settle(phone.refresh());
    assert.match(phone.state.machinesProblem, new RegExp(why));
    assert.equal(phone.resets, 1, "开着的页面、在途的请求一起作废");
    assert.equal(phone.session.known(), false);
    const sent = business().length;
    await settle(phone.refresh());
    assert.equal(business().length, sent);
    hub.oldHub = hub.denied = false;
    hub.machines = bound;
    await phone.refresh();
    assert.equal(phone.state.machine?.id ?? null, bound.includes(MAC) ? MAC.id : null);
    assert.equal(phone.state.choosing, bound.includes(MAC) ? undefined : "书房 Mac");
  }
}
{
  // 问不到名单：停在问不到，不猜，说得出原因；通了自己往下走。记着上次那台也一样，不拿它顶着。
  for (const stored of [null, { id: MAC.id, name: MAC.name }]) {
    const { phone } = world({ machines: [MAC], stored });
    const ask = async (fail) => (await settle(phone.session.refresh(async () => { throw fail; }, async () => assert.fail("还没问到")))).error;
    assert.equal((await ask(new TypeError("Network request failed"))).message, "连不上 Hub：Network request failed");
    for (const status of [401, 403, 500]) {
      await ask(new ApiError(status, "不行", null));
      assert.match(phone.state.machinesProblem, status === 401 ? /^这把 key 不能用了/ : /^连不上 Hub：不行$/);
      assert.equal(phone.session.known(), false);
    }
    assert.match((await settle(phone.session.refresh(async () => "<html>", async () => assert.fail("还没问到")))).error.message, /看不懂/);
    await phone.refresh();
    assert.equal(phone.state.machinesProblem, null);
    assert.deepEqual(phone.state.tasks, ["t-aaaa1111"]);
    // 问到过以后，一时连不上不碍事：Hub 自己会核对编号。
    for (const fail of [new TypeError("Network request failed"), new ApiError(502, "", null)]) {
      let pulled = 0;
      await phone.session.refresh(async () => { throw fail; }, async () => { pulled += 1; });
      assert.equal(pulled, 1);
      assert.equal(phone.state.machine.id, MAC.id);
      assert.equal(phone.state.machinesProblem, null);
    }
  }
}

// —— 直连本机 ——
{
  const { hub, phone } = world({ viaHub: false, stored: { id: MAC.id, name: MAC.name } });
  await phone.refresh();
  assert.deepEqual(hub.seen, ["/api/tasks"], "不带编号，不问列表");
  assert.equal(phone.session.known(), true, "直连：一打开就挂");
  assert.equal(phone.state.machine, null);
}

// —— 文字和存法 ——
const now = new Date("2026-12-22T10:00:00+08:00");
assert.equal(machineLabel(MAC, [MAC, WIN]), "书房 Mac");
assert.equal(machineLabel(MAC, [MAC, { ...WIN, name: MAC.name }]), "书房 Mac · aaaa1111");
assert.equal(machineSeenText(MAC, now), "在线");
assert.equal(machineSeenText({ ...MAC, online: false }, now), "不在线，上次在线是 12-21 16:07");
assert.equal(machineSeenText({ ...MAC, online: false, lastSeenAt: null }, now), "还没连上过");
assert.equal(
  hubOfflineText({ error: "", hubOffline: true, bound: true, lastSeen: null }, now, "台式机"),
  "「台式机」不在线。在那台电脑上打开 Navi，它会自动连回来",
);
assert.equal(hubMachineProblemOf(409, { error: "任务在跑" }), null, "本机自己的 409 不算");
assert.equal(hubMachineProblemOf(400, { hubMachine: "unknown" }), null);
for (const bad of [null, "", "{", "null", "[]", '{"id":"x"}', '{"hub":"h","id":""}']) assert.equal(parseMachineRecord(bad), null);
assert.deepEqual(parseMachineRecord('{"hub":"https://h","id":"x","name":"n","more":1}'), { hub: "https://h", id: "x", name: "n" });

// —— 接线 ——
const src = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
const api = src("lib/api.ts");
assert.match(api, /machineId: currentMachine\.requestId,\s*machineName: currentMachine\.spokenName,/);
assert.match(api, /onMachineProblem: currentMachine\.problem/);
assert.match(api, /taskReviewFileUrl:[\s\S]{0,80}withHubMachine\([\s\S]{0,260}machine\?\.id \?\? null/, "截图绕过 call，编号在这里补");
assert.match(src("lib/data.ts"), /refreshAll = [\s\S]{0,40}currentMachine\.refresh\(api\.hubMachines, pullAll\)/);
assert.match(src("app/_layout.tsx"), /loadHubMachine\(\)\]\);\s*currentMachine\.restore\(\);/, "开屏先读回上次那台，再拉第一轮");
assert.match(src("lib/config.ts"), /cachedMachine\.hub !== cached\) return null/, "换了 Hub 地址，记着的那台不作数");
for (const page of ["app/task/[id].tsx", "app/new.tsx", "app/project-new.tsx", "app/groups.tsx"]) {
  assert.match(src(page), /return \(?\s*<MachinePage>/, `${page}：知道是哪台才挂，换了就收`);
}
for (const file of ["app/task/[id].tsx", "app/new.tsx", "components/QuestionCard.tsx"]) {
  assert.match(src(file), /delivered\) dropSent\(\)/, `${file}：晚到的成功只扔发出去的那一版`);
}
assert.match(src("components/ReplyComposer.tsx"), /onRestoreText=\{\(restored\) => onInputChange\(\(typed\) =>/, "撤回晚到：接在此刻的字前面，不拿当时的盖回去");
const task = src("app/task/[id].tsx");
assert.match(task, /useDraft<string>\("reply", id\)/);
assert.match(task, /taskWorkspace\(id\)[^\n]*\n\s*if \(!here\(\)\) return;/, "删除：问完换了电脑就不往下走");
assert.match(task, /if \(!here\(\)\) return;\s*removeTask\(id\)/);
assert.match(src("components/QuestionCard.tsx"), /useDraft<[^>]+>\("answer"/);
assert.match(src("app/new.tsx"), /useDraft<[^>]+>\("new-task", ""\)/);
assert.match(src("app/new.tsx"), /if \(here\(\)\) leaveSheetFor\(router, `\/task\/\$\{t\.id\}`, here\)/, "建完换了电脑：不把那个任务开在另一台上");
assert.match(src("lib/useDraft.ts"), /useState\(\(\) => draftScope\(getBaseURL\(\), useStore\.getState\(\)\.machine\?\.id \?\? null\)\)/, "写给哪一台，页面打开时就定下");
assert.deepEqual(STORED_KEYS.hubMachine, { current: "navi.hubMachine", legacy: [] });

console.log("PASS hub machines: one machine used as before, several need a pick that is remembered, every request carries the id, a switch voids what is still in flight, offline names the machine, unbinding stops for a new pick, and saved connections from older versions keep working");
