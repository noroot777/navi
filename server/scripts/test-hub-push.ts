// 手机系统通知（docs/hub.md 第 17 节），真 Hub + 真本机 + 假 APNs（HTTP/2，验 JWT）：
//   ① 密钥：只有管理员能看能配；不是 P-256 的 .p8 拒；只存 0600 的文件、哪个接口都不回；没配时手机问到「没配」；
//   ② 登记：重复登记一份、系统换令牌就地换、换账号登记只归新的、注销、接口不回令牌；
//   ③ 整条路：本机任务失败 → 手机收到，头、环境都对，标题、正文、分组、任务号、机器编号封着，解开都对；名下没有手机时内容不离开本机；
//   ④ 只发给主人：没绑的、改过的、过了时间的、绑定号对不上的、重放的（Hub 重启之后也一样）都拒；
//   ⑤ 解绑、停用、重置密钥、换了账号登记、删了推送密钥、本机自己撤回：排着的不再发；
//      正等苹果的流名额的、换密钥后抢先重新登记的也一样；
//   ⑥ 断网：恢复后补发一次；已经处理掉的（哪怕才几秒、哪怕正等 Hub 答复）、过了期的不补；等答复时关掉经 Hub 访问就不送；答复丢了重送，手机只收到一条；桌面通知照常；
//   ⑦ 苹果说令牌失效就删登记（失效之后又登记过的留着）、密钥被拒写在设置里且发成一次就清掉、5xx 重试、连不上说得清；
//   ⑧ 一个账号发太多只发限额以内的，不耽误别人；过长截到 4096 字节以内，不切坏字；Hub 重启接着发；
//      等苹果的流名额等到超时的，不留在队里；
//   ⑨ 老 Hub 没有这个地址：本机不重试、不刷日志；预览实例不发；
//      留着数据从上一版更新：缺列的队列表重建，排着的丢掉，登记还在，新的照发；
//   ⑩ 库里不留内容，日志里没有标题、正文、令牌、私钥，假苹果那边看不到明文。
//
// 跑法：npm -w server run test:hub-push
import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hubMachineId } from "@navi/shared/hub";
import type { PushDeviceView, PushEnvironment, PushKeyView, PushStatus, PushTestResult } from "@navi/shared/hub-push";
import { bearer, bind, cleanup, http, navi, newMachine, scratch, sleep, sse, startHub, type Hub, type Machine } from "./hub-test-kit.js";
import { createClient } from "../src/db/node-sqlite-client.js";
import { ensureHubPushSchema } from "../src/db/schema-hub-push.js";
import { bindLocal, startLocalNavi, writeWebRoot } from "./hub-local-kit.js";
import { Between, envelope, FakeApns, KEY_ID, notice, notify, p8, p8Secret, phone, TEAM_ID, until } from "./hub-push-kit.js";

const SECRET = "机密标题";
const SECRET_BODY = "机密正文";
const token = (seed: string) => Buffer.from(seed.padEnd(32, "-")).toString("hex");
const step = (text: string) => console.log(`✓ ${text}`);

const apns = new FakeApns();
const between = new Between();
try {
  const hubEnv: Record<string, string> = { NAVI_TEST_APNS_ORIGINS: await apns.start() };
  const hub: Hub = await startHub("push", { publicUrl: await between.start(), env: hubEnv });
  between.target = hub.port;
  const admin = bearer(hub.adminKey);
  let member = bearer(hub.memberKey);
  const hubDb = join(hub.data, "navi.db");
  const rows = (file: string, sql: string, ...args: string[]): any[] => {
    const db = new DatabaseSync(file, { timeout: 5_000 });
    try { return db.prepare(sql).all(...args); } finally { db.close(); }
  };
  const status = async (who = member): Promise<PushStatus> => (await http(hub.port, "GET", "/api/hub/push", { headers: who })).json();
  const keyView = async (): Promise<PushKeyView> => (await http(hub.port, "GET", "/api/hub/push/key", { headers: admin })).json();
  const register = (who: Record<string, string>, value: string, patch: { environment?: PushEnvironment; name?: string; replaces?: string; sealKey?: string } = {}) =>
    http(hub.port, "POST", "/api/hub/push/devices", { headers: who, body: { token: value, environment: "production", name: "iPhone", sealKey: phone.sealKey, ...patch } });
  const test = async (who: Record<string, string>, id: string): Promise<PushTestResult> => (await http(hub.port, "POST", `/api/hub/push/devices/${id}/test`, { headers: who })).json();
  const jobs = () => rows(hubDb, "SELECT * FROM hub_push_jobs");
  const putKey = (body: object, who = admin) => http(hub.port, "PUT", "/api/hub/push/key", { headers: who, body });

  // ① 密钥
  {
    // 这一份测的是配了自己密钥、直接发的那条路；中转见 test-hub-push-relay.ts。
    assert.equal((await http(hub.port, "PATCH", "/api/hub/push/relay", { headers: admin, body: { enabled: false } })).status, 200);
    assert.deepEqual(await status(), { ready: false, reason: "unconfigured", detail: null, relay: null, devices: [] });
    assert.equal((await keyView()).configured, false);
    for (const [method, body] of [["GET", undefined], ["PUT", { p8, keyId: KEY_ID, teamId: TEAM_ID }], ["DELETE", undefined]] as const) {
      assert.equal((await http(hub.port, method, "/api/hub/push/key", { headers: member, body })).status, 403, `成员不能 ${method} 密钥`);
    }
    assert.equal((await http(hub.port, "GET", "/api/hub/push")).status, 401, "没登录的不答");
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    for (const [bad, why] of [[p8.replace(/\n.{20}/, "\n"), "改坏的"], [rsa, "RSA"], [p384, "P-384"], ["不是密钥", "乱写的"]] as const) {
      const refused = await putKey({ p8: bad, keyId: KEY_ID, teamId: TEAM_ID });
      assert.equal(refused.status, 400, why);
      assert.ok(!refused.text.includes(bad.slice(30, 60)) || bad.length < 60, "报错里不带文件内容");
    }
    assert.equal((await putKey({ keyId: KEY_ID, teamId: TEAM_ID })).status, 400, "头一次配要有文件");
    assert.equal((await putKey({ p8, keyId: "short", teamId: TEAM_ID })).status, 400);
    const saved = await putKey({ p8, keyId: KEY_ID, teamId: TEAM_ID });
    assert.equal(saved.status, 200, saved.text);
    assert.deepEqual({ ...saved.json(), updatedAt: null }, { configured: true, keyId: KEY_ID, teamId: TEAM_ID, updatedAt: null, problem: null });
    assert.ok(!saved.text.includes(p8Secret) && !JSON.stringify(await keyView()).includes(p8Secret), "私钥不回");
    if (process.platform !== "win32") assert.equal(statSync(`${hubDb}.apns.json`).mode & 0o777, 0o600);
    assert.equal((await status()).ready, true);
    step("密钥：只有管理员能配，坏的拒，私钥不回，文件 0600");
  }

  // ② 登记
  {
    const first: PushDeviceView = (await register(member, token("a").toUpperCase(), { name: "  李四的\niPhone " })).json();
    assert.equal(first.name, "李四的 iPhone");
    const again: PushDeviceView = (await register(member, token("a"), { environment: "development", name: "新名字" })).json();
    assert.deepEqual([again.id, again.environment, again.name], [first.id, "development", "新名字"], "同一个令牌再登记是更新");
    const rotated: PushDeviceView = (await register(member, token("b"), { replaces: first.id })).json();
    assert.equal(rotated.id, first.id, "系统换了令牌：就地换");
    const listed = await http(hub.port, "GET", "/api/hub/push", { headers: member });
    assert.equal(listed.json().devices.length, 1);
    assert.ok(!listed.text.includes(token("a")) && !listed.text.includes(token("b")), "接口不回令牌");
    const moved: PushDeviceView = (await register(admin, token("b"))).json();
    assert.deepEqual([(await status()).devices.length, (await status(admin)).devices.length], [0, 1], "换了账号登记只归新的");
    assert.equal((await http(hub.port, "POST", `/api/hub/push/devices/${moved.id}/test`, { headers: member })).status, 404, "别人的手机发不了测试");
    assert.equal((await http(hub.port, "DELETE", `/api/hub/push/devices/${moved.id}`, { headers: member })).status, 200);
    assert.equal((await status(admin)).devices.length, 1, "别人的手机注销不掉");
    for (let i = 0; i < 2; i++) assert.equal((await http(hub.port, "DELETE", `/api/hub/push/devices/${moved.id}`, { headers: admin })).status, 200, "注销可以重复");
    assert.equal((await status(admin)).devices.length, 0);
    for (const body of [{ token: "xyz" }, { token: token("a"), environment: "staging", name: "x" }, { token: token("a"), environment: "production" }]) {
      assert.equal((await http(hub.port, "POST", "/api/hub/push/devices", { headers: member, body })).status, 400);
    }
    assert.equal((await register(member, token("a"), { sealKey: Buffer.alloc(32).toString("base64") })).status, 400, "公钥不对的不收");
    step("登记：重复一份、换令牌、换账号、注销");
  }

  // ③ 整条路
  const webRoot = join(scratch, "push-web");
  writeWebRoot(webRoot, "9.9.9", "push");
  const local = await startLocalNavi("push-local", webRoot);
  const localDb = join(scratch, "push-local-data", "navi.db");
  const { code } = (await http(hub.port, "POST", "/api/hub/bind-code", { headers: member })).json();
  await bindLocal(local, hub.url, code);
  const repo = join(scratch, "push-repo");
  mkdirSync(repo, { recursive: true });
  const project = (await local.call("POST", "/api/projects", { repoPath: repo, name: "示范项目" })).json();
  assert.ok(project.id, JSON.stringify(project));
  const desktop: any[] = [];
  const closeDesktop = sse(local.port, "/api/events", {}, (event) => { if (event.type === "task.notify") desktop.push(event); });
  // 头一次全量对账在启动 5 秒后，之前的动静都攒着。
  await sleep(5_500);
  /** 建一个任务，让它落成失败。 */
  const fail = async (title: string): Promise<string> => {
    const created = await local.call("POST", "/api/tasks", { projectId: project.id, title, body: SECRET_BODY });
    assert.ok(created.status < 300, created.text);
    const task = created.json();
    const patched = await local.call("PATCH", `/api/tasks/${task.id}`, { status: "failed" });
    assert.equal(patched.status, 200, patched.text);
    await until(() => desktop.some((one) => one.taskId === task.id), `「${title}」的桌面通知`);
    return task.id;
  };
  const localQueue = () => rows(localDb, "SELECT * FROM hub_local_notices");
  {
    await fail(`${SECRET}-没手机`);
    await until(() => between.envelopes.length > 0 && !localQueue().length, "问过一句、本机丢掉");
    assert.ok(between.envelopes.every((one) => !one.notices.length) && !between.carried(SECRET), "名下没有手机：只问一句，内容不离开本机");

    await register(member, token("dev"), { environment: "development", name: "开发机" });
    await register(member, token("prod"), { name: "正式机" });
    const taskId = await fail(`${SECRET}-一`);
    const [dev] = await until(() => { const got = apns.delivered(token("dev")); return got.length ? got : null; }, "开发机收到");
    const [prod] = await until(() => { const got = apns.delivered(token("prod")); return got.length ? got : null; }, "正式机收到");
    assert.deepEqual([dev!.environment, prod!.environment], ["development", "production"], "按登记的环境选地址");
    const machine = (await http(hub.port, "GET", "/api/hub/machines", { headers: member })).json()[0];
    const { title, subtitle, body, thread, ...where } = prod!.shown;
    assert.deepEqual(where, { taskId, projectId: project.id, kind: "failed", machine: machine.id });
    assert.deepEqual(Object.keys(prod!.body).sort(), ["aps", "sealed"], "封起来的之外只有 aps");
    assert.deepEqual([prod!.body.aps["mutable-content"], prod!.body.aps.alert], [1, { title: "Navi", body: "有新通知，打开 Navi 查看" }], "解不开时显示的那一句不含内容");
    const shown = desktop.find((one) => one.taskId === taskId);
    assert.deepEqual([title, subtitle, body, thread], [shown.title, shown.subtitle, shown.body, taskId], "字和桌面通知一样，同一条任务归一组");
    const { headers } = prod!;
    assert.deepEqual([headers["apns-topic"], headers["apns-push-type"], headers["apns-priority"]], ["dev.navi.mobile", "alert", "10"]);
    assert.match(headers["apns-id"]!, /^[0-9a-f-]{36}$/);
    assert.equal(headers["apns-collapse-id"], dev!.headers["apns-collapse-id"]);
    assert.ok(Number(headers["apns-expiration"]) * 1000 > Date.now(), "带有效期");
    await until(() => !jobs().length && !localQueue().length, "两边的队列都清空");
    step("整条路：本机失败 → 两部手机各一条；没有手机时内容不离开本机");

    // 令牌、连接复用。
    const sessions = apns.sessions;
    await fail(`${SECRET}-二`);
    await until(() => apns.delivered(token("prod")).length === 2 && apns.delivered(token("dev")).length === 2, "第二条");
    assert.equal(apns.sessions, sessions, "连接复用");
    assert.equal(new Set(apns.got.map((one) => one.jwt)).size, 1, "签一次用到底");
  }

  // ④ 只发给主人
  const memberMachine: Machine = newMachine("push-member");
  const adminMachine: Machine = newMachine("push-admin");
  const memberPrint = await bind(hub, hub.memberKey, memberMachine, "书房的 Mac");
  await bind(hub, hub.adminKey, adminMachine, "张三的 Mac");
  {
    await register(admin, token("boss"));
    const before = apns.got.length;
    const mine = notice({ title: "给张三的" });
    assert.deepEqual((await notify(hub, adminMachine, [{ ...mine, userId: "李四", ownerUserId: "李四" } as never])).json(), { ok: true, wanted: true });
    await until(() => apns.delivered(token("boss")).length === 1, "张三收到");
    await sleep(300);
    assert.equal(apns.got.length, before + 1, "只有张三的手机收到，请求里自报的账号不算");

    const stranger = await notify(hub, newMachine("push-stranger"), [notice()]);
    assert.deepEqual([stranger.status, stranger.json().notify], [403, "unbound"]);
    const forged = envelope(hub, newMachine("push-forger"), [notice()]);
    const post = (body: unknown) => http(hub.port, "POST", "/_hub/notify", { body });
    assert.equal((await post({ ...forged, publicKey: memberMachine.publicKey })).status, 401, "拿别人的公钥、自己的签名");
    assert.equal((await post({ ...envelope(hub, memberMachine, []), payload: JSON.stringify({ notices: [notice()] }) })).status, 401, "换过内容");
    assert.equal((await notify(hub, memberMachine, [notice()], { ts: Date.now() - 3 * 60_000 })).status, 400, "过了时间");
    assert.equal((await notify(hub, memberMachine, [notice()], { bindingId: "someone-elses-binding" })).status, 403, "绑定号对不上");
    assert.equal((await notify(hub, memberMachine, [], { payload: "x".repeat(200_000) })).status, 413);
    assert.equal((await notify(hub, memberMachine, [], { payload: "{}" })).status, 400);
    assert.equal((await post({})).status, 400);
    const captured = envelope(hub, adminMachine, [notice({ title: "会被重放" })]);
    assert.equal((await post(captured)).status, 200);
    await until(() => apns.delivered(token("boss")).length === 2, "头一次照发");
    assert.equal((await post(captured)).status, 409, "重放");
    await hub.restart();
    assert.equal((await post(captured)).status, 409, "Hub 重启之后重放也认得出");
    // 换一封签名重送同一条：收下，但不再发。
    assert.equal((await notify(hub, adminMachine, [mine])).status, 200);
    assert.equal((await notify(hub, adminMachine, [notice({ at: new Date(Date.now() - 2 * 3_600_000).toISOString(), title: "太旧的" })])).status, 200);
    await sleep(500);
    assert.equal(apns.delivered(token("boss")).length, 2, "重放的、收过的、过了期的都没有再发");

    await notify(hub, memberMachine, [notice({ title: "哪台" })]);
    const named = await until(() => apns.delivered(token("prod")).find((one) => one.shown.title === "哪台"), "书房那台的");
    assert.equal(named.shown.subtitle, "项目 · 书房的 Mac", "名下不止一台时看得出是哪台");
    assert.equal(named.shown.machine, hubMachineId(memberPrint));

    // 旧应用没有公钥：照收，通知里不带内容。
    await register(admin, token("old-app"), { sealKey: undefined });
    await notify(hub, adminMachine, [notice({ title: SECRET })]);
    const [plain] = await until(() => { const got = apns.delivered(token("old-app")); return got.length ? got : null; }, "旧应用也收到");
    assert.deepEqual([Object.keys(plain!.body), plain!.body.aps["mutable-content"]], [["aps"], undefined]);
    assert.match(plain!.shown.body, /更新 iPhone 上的 Navi/);
    await http(hub.port, "DELETE", `/api/hub/push/devices/${(await status(admin)).devices[0]!.id}`, { headers: admin });
    step("只发给主人：伪造、改过、过时、重放都拒；旧应用收到的不带内容");
  }

  // ⑤ 排着的不再发
  {
    /** 先让苹果答 503，一条通知排着等重试；做完那件事苹果好了，看它还发不发。 */
    const never = async (what: string, act: () => Promise<unknown>, machine = memberMachine, device = "prod") => {
      apns.answers.set(token(device), { status: 503, reason: "ServiceUnavailable" });
      const title = `不该到-${what}`;
      await notify(hub, machine, [notice({ title })]);
      await until(() => apns.got.some((one) => one.token === token(device) && one.shown.title === title), `${what}：头一次`);
      await act();
      apns.answers.clear();
      await sleep(3_000);
      assert.ok(!apns.got.some((one) => one.status === 200 && one.token === token(device) && one.shown.title === title), `${what}以后不再发`);
      assert.equal(jobs().length, 0, `${what}以后排着的也没了`);
    };
    // 对照：什么都没做，苹果好了就补上。
    apns.answers.set(token("prod"), { status: 503, reason: "ServiceUnavailable" });
    await notify(hub, memberMachine, [notice({ title: "会重试" })]);
    await until(() => apns.got.some((one) => one.status === 503), "头一次 503");
    apns.answers.clear();
    await until(() => apns.delivered(token("prod")).some((one) => one.shown.title === "会重试"), "重试之后到了");
    const tries = apns.got.filter((one) => one.token === token("prod") && one.shown.title === "会重试");
    assert.equal(new Set(tries.map((one) => one.headers["apns-id"])).size, 1, "重试沿用同一个号");

    /** 本机说这几条不用发了。 */
    const withdraw = async (machine: Machine, ids: unknown) => {
      const done = await notify(hub, machine, [], { payload: JSON.stringify({ notices: [], withdrawn: ids }) });
      assert.deepEqual([done.status, done.json()], [200, { ok: true, wanted: true }], done.text);
    };
    await never("本机撤回", async () => {
      const ids = jobs().map((job) => job.notice_id);
      await withdraw(adminMachine, ids);
      assert.equal(jobs().length, ids.length, "别的电脑撤不了");
      for (const junk of ["x", [1, null, "短"], { id: ids[0] }]) await withdraw(memberMachine, junk);
      assert.equal(jobs().length, ids.length, "看不懂的略过");
      await withdraw(memberMachine, ids);
    });
    const late = notice({ title: "撤回先到" });
    await withdraw(memberMachine, [late.id]);
    await notify(hub, memberMachine, [late]);
    assert.equal(jobs().length, 0, "撤回先到，那条后到也不排");

    await never("解绑", () => http(hub.port, "DELETE", `/api/hub/bindings/${memberPrint}`, { headers: member }));
    assert.equal((await notify(hub, memberMachine, [notice()])).status, 403);
    await bind(hub, hub.memberKey, memberMachine, "书房的 Mac");
    await never("命令行解绑", async () => assert.equal(navi(hub.data, ["hub", "unbind", memberPrint]).status, 0));
    await bind(hub, hub.memberKey, memberMachine, "书房的 Mac");
    await never("换绑到别的账号", () => bind(hub, hub.adminKey, memberMachine, "书房的 Mac"));
    await bind(hub, hub.memberKey, memberMachine, "书房的 Mac");
    await never("换了账号登记", () => register(admin, token("prod")));
    await register(member, token("prod"));
    await never("注销", async () => http(hub.port, "DELETE", `/api/hub/push/devices/${(await status()).devices[0]!.id}`, { headers: member }));
    await register(member, token("prod"));
    await never("删了推送密钥", () => http(hub.port, "DELETE", "/api/hub/push/key", { headers: admin }));
    assert.deepEqual((await notify(hub, memberMachine, [])).json(), { ok: true, wanted: false }, "没密钥就不要内容");
    assert.equal((await putKey({ p8, keyId: KEY_ID, teamId: TEAM_ID })).status, 200);

    await never("重置个人密钥", async () => {
      member = bearer((await http(hub.port, "POST", "/api/auth/rotate-key", { headers: member })).json().key);
    });
    assert.equal((await status()).devices.length, 0, "旧密钥登记的都不算数了");
    await register(member, token("prod"));
    // 手机抢在 Hub 收拾旧登记之前，拿新密钥又登记上了：换密钥之前排着的照样不发给它。
    const rotate = async () => { member = bearer((await http(hub.port, "POST", "/api/auth/rotate-key", { headers: member })).json().key); };
    await never("重置个人密钥、马上重新登记", async () => {
      await rotate();
      assert.equal((await register(member, token("prod"))).status, 200);
    });
    const before = (await status()).devices[0]!.id;
    await never("重置个人密钥、换令牌重新登记", async () => {
      await rotate();
      assert.equal((await register(member, token("prod-2"), { replaces: before })).status, 200);
    });
    await sleep(500);
    assert.ok(!apns.got.some((one) => one.token === token("prod-2")), "新令牌也收不到旧的");
    await register(member, token("prod"), { replaces: (await status()).devices[0]!.id });
    await notify(hub, memberMachine, [notice({ title: "重新登记以后的" })]);
    await until(() => apns.delivered(token("prod")).some((one) => one.shown.title === "重新登记以后的"), "新的照发");
    const userId = rows(hubDb, "SELECT id FROM users WHERE name = '李四'")[0].id;
    await never("停用账号", () => http(hub.port, "POST", `/api/users/${userId}/suspend`, { headers: admin }));
    assert.equal((await notify(hub, memberMachine, [notice()])).status, 403);
    await http(hub.port, "POST", `/api/users/${userId}/resume`, { headers: admin });
    assert.equal((await status()).devices.length, 0, "恢复以后要重新打开通知");
    await register(member, token("prod"));
    step("解绑、换绑、停用、重置密钥、换账号登记、删推送密钥：排着的不再发");
  }

  // ⑤ 之二：连着苹果、在等流的名额时撤销。Hub 刚起、新连接只有一条流，头一条占着不答，后面的都在等。
  {
    const queued = async (what: string, act: () => Promise<unknown>) => {
      await hub.restart();
      apns.hold = true;
      const [first, second] = [`占着-${what}`, `还没出站-${what}`];
      await notify(hub, memberMachine, [notice({ title: first })]);
      await until(() => apns.got.some((one) => one.shown.title === first), `${what}：头一条占住`);
      await notify(hub, memberMachine, [notice({ title: second })]);
      await sleep(500);
      await act();
      apns.release();
      return { second: () => apns.got.some((one) => one.shown.title === second) };
    };
    const { second } = await queued("什么都没做", async () => {});
    await until(second, "对照：名额放开就发");
    for (const [what, act, undo] of [
      ["本机撤回", () => notify(hub, memberMachine, [], { payload: JSON.stringify({ notices: [], withdrawn: jobs().map((job) => job.notice_id) }) }), async () => {}],
      ["解绑", () => http(hub.port, "DELETE", `/api/hub/bindings/${memberPrint}`, { headers: member }), () => bind(hub, member.authorization.slice(7), memberMachine, "书房的 Mac")],
      ["注销", async () => http(hub.port, "DELETE", `/api/hub/push/devices/${(await status()).devices[0]!.id}`, { headers: member }), () => register(member, token("prod"))],
      ["删了推送密钥", () => http(hub.port, "DELETE", "/api/hub/push/key", { headers: admin }), () => putKey({ p8, keyId: KEY_ID, teamId: TEAM_ID })],
    ] as const) {
      const after = await queued(what, act);
      await sleep(1_000);
      assert.ok(!after.second(), `${what}以后，在等名额的那一条不再发`);
      assert.equal(jobs().length, 0);
      await undo();
    }
    // 发测试走的是同一道：等着的时候手机改登记成开发环境，不往旧的那边发。
    let result: Promise<PushTestResult>;
    const from = apns.got.length;
    await queued("测试", async () => {
      result = test(member, (await status()).devices[0]!.id);
      await sleep(300);
      await register(member, token("prod"), { environment: "development" });
    });
    const changed = await result!;
    assert.ok(!changed.ok && !changed.removed && /刚刚变了/.test(changed.error), JSON.stringify(changed));
    assert.ok(!apns.got.slice(from).some((one) => one.environment === "production" && one.shown.kind === "test"), "没往旧环境发");
    await register(member, token("prod"));
    await until(() => !jobs().length, "剩下的发完");
    step("在等苹果的流名额时解绑、注销、删密钥、改登记：轮到时不再发");
  }

  // ⑥ 断网与补发
  {
    const sent = (title: string) => apns.delivered(token("prod")).filter((one) => one.shown.title === title).length;
    between.mode = "down";
    const handled = await fail(`${SECRET}-断网时失败、后来不用管了`);
    await fail(`${SECRET}-断网时失败`);
    const old = await fail(`${SECRET}-断网太久`);
    await until(() => localQueue().length === 3, "三条都在本机等着");
    assert.equal((await local.call("PATCH", `/api/tasks/${handled}`, { status: "backlog" })).status, 200);
    {
      const db = new DatabaseSync(localDb, { timeout: 5_000 });
      db.prepare("UPDATE hub_local_notices SET at = at - 7200000 WHERE task_id = ?").run(old);
      db.close();
    }
    between.mode = "pass";
    await until(() => sent(`${SECRET}-断网时失败`) === 1, "恢复后补发", 45_000);
    await until(() => !localQueue().length, "本机清空");
    await sleep(500);
    assert.deepEqual([sent(`${SECRET}-断网时失败、后来不用管了`), sent(`${SECRET}-断网太久`)], [0, 0], "处理掉的、过了期的不补");

    between.mode = "lost";
    const from = between.envelopes.length;
    await fail(`${SECRET}-答复丢了`);
    await until(() => sent(`${SECRET}-答复丢了`) === 1, "Hub 其实收到了");
    assert.ok(localQueue().length === 1, "本机没收到答复，还留着");
    between.mode = "pass";
    await until(() => !localQueue().length, "重送之后清空", 45_000);
    assert.ok(between.envelopes.slice(from).filter((one) => one.notices.length).length >= 2, "确实重送过");
    await sleep(500);
    assert.equal(sent(`${SECRET}-答复丢了`), 1, "手机只收到一条");

    // 断了几秒就好：发生没多久的也要看是不是已经处理掉了。
    between.mode = "down";
    const quick = await fail(`${SECRET}-几秒内就处理掉`);
    assert.equal((await local.call("PATCH", `/api/tasks/${quick}`, { status: "backlog" })).status, 200);
    between.mode = "pass";
    await until(() => !localQueue().length, "本机清空");
    await sleep(500);
    assert.equal(sent(`${SECRET}-几秒内就处理掉`), 0, "刚发生就处理掉的也不补");

    // 等 Hub 答复的那几秒里变了的，照变了以后的算。
    const answering = async (title: string, act: (taskId: string) => Promise<unknown>) => {
      between.mode = "slow";
      const taskId = await fail(title);
      await until(() => between.asking > 0, "正等 Hub 答复");
      await act(taskId);
      between.answer();
      await until(() => !localQueue().length, "本机清空");
      await sleep(500);
      assert.ok(!between.carried(title) && sent(title) === 0, `${title}：内容没离开本机`);
    };
    const allow = async (enabled: boolean) => assert.equal((await local.call("PATCH", "/api/hub/connection", { enabled })).status, 200);
    await answering(`${SECRET}-等答复时关掉经 Hub 访问`, () => allow(false));
    await fail(`${SECRET}-关着的时候`);
    await allow(true);
    await answering(`${SECRET}-等答复时处理掉`, (taskId) => local.call("PATCH", `/api/tasks/${taskId}`, { status: "backlog" }));
    assert.ok(!between.carried(`${SECRET}-关着的时候`), "关着的时候发生的不送");
    await fail(`${SECRET}-又打开了`);
    await until(() => sent(`${SECRET}-又打开了`) === 1, "打开以后照发");

    await hub.stop();
    await fail(`${SECRET}-Hub 重启期间`);
    await hub.restart();
    await until(() => sent(`${SECRET}-Hub 重启期间`) === 1, "Hub 回来以后补发", 45_000);
    step("断网、答复丢了、Hub 重启：补发且不重复，处理掉的和过期的不补，桌面通知一直照常");
  }

  // ⑦ 苹果的各种答复
  {
    const mine = async (who = member) => (await status(who)).devices[0]!;
    apns.answers.set(token("prod"), { status: 410, reason: "Unregistered", timestamp: Date.now() - 60_000 });
    assert.equal((await test(member, (await mine()).id)).ok, false);
    assert.equal((await status()).devices.length, 1, "失效那一刻之后又登记过的，留着");
    apns.answers.set(token("prod"), { status: 410, reason: "Unregistered", timestamp: Date.now() + 1_000 });
    await notify(hub, memberMachine, [notice()]);
    await until(async () => !(await status()).devices.length, "410：删登记");
    await register(member, token("prod"));
    apns.answers.set(token("prod"), { status: 400, reason: "BadDeviceToken" });
    const dead = await test(member, (await mine()).id);
    assert.ok(!dead.ok && dead.removed && /失效/.test(dead.error), JSON.stringify(dead));
    apns.answers.clear();
    await register(member, token("prod"));

    apns.all = { status: 403, reason: "InvalidProviderToken" };
    const rejected = await test(member, (await mine()).id);
    assert.ok(!rejected.ok && !rejected.removed && /不认这把密钥/.test(rejected.error), JSON.stringify(rejected));
    assert.match((await keyView()).problem ?? "", /不认这把密钥/);
    assert.deepEqual([(await status()).ready, (await status()).reason], [false, "key_rejected"]);
    apns.all = null;
    assert.deepEqual(await test(member, (await mine()).id), { ok: true });
    assert.equal((await keyView()).problem, null, "发成一次就清掉");

    const sessions = apns.sessions;
    assert.equal((await putKey({ keyId: "WRONG12345", teamId: TEAM_ID })).status, 200, "只改编号可以不带文件");
    assert.match((await test(member, (await mine()).id) as { error: string }).error, /不认这把密钥/);
    assert.ok(apns.sessions > sessions, "换了密钥就换连接");
    assert.equal((await putKey({ keyId: KEY_ID, teamId: TEAM_ID })).status, 200);

    await apns.down();
    await register(admin, token("boss"));
    const cut = await test(admin, (await mine(admin)).id);
    assert.ok(!cut.ok && /连不上苹果.*api\.push\.apple\.com:443/.test(cut.error), JSON.stringify(cut));
    // 苹果连不上时排着，Hub 重启之后接着发。
    await notify(hub, adminMachine, [notice({ title: "等苹果回来" })]);
    await hub.restart();
    await apns.up();
    await until(() => apns.delivered(token("boss")).some((one) => one.shown.title === "等苹果回来"), "Hub 重启后接着发", 45_000);
    step("令牌失效删登记、密钥被拒写在设置里、连不上说得清、Hub 重启接着发");
  }

  // ⑧ 上限
  {
    const flood = Array.from({ length: 80 }, (_, i) => notice({ title: `刷屏-${i}`, taskId: "flood" }));
    const flooded = () => apns.delivered(token("prod")).filter((one) => one.shown.taskId === "flood").length;
    for (let i = 0; i < flood.length; i += 20) assert.equal((await notify(hub, memberMachine, flood.slice(i, i + 20))).status, 200);
    const huge = notice({ title: "👨‍👩‍👧‍👦题\"\\".repeat(100), body: "很长的正文\n\u0001".repeat(900), subtitle: "项".repeat(400) });
    await notify(hub, adminMachine, [huge]);
    const long = await until(() => apns.delivered(token("boss")).find((one) => one.headers["apns-collapse-id"] === huge.id), "别人的照到");
    assert.ok(long.bytes <= 4_096 && long.bytes > 3_500, `截到 4096 以内，也不多截：${long.bytes}`);
    assert.ok(!/�/.test(JSON.stringify(long.shown)) && long.shown.body.endsWith("…"));
    await until(() => !jobs().length, "发完", 45_000);
    assert.ok(flooded() <= 60 && flooded() >= 50, `一个账号 10 分钟最多 60 条：${flooded()}`);
    assert.match(hub.log(), /通知太多/);
    step("刷屏只发限额以内的，不耽误别人；过长截到 4096 字节以内");
  }

  // ⑧ 之二：苹果一直不给流的名额，等到超时的那条要从队里出来，不能连同内容一直占着。
  {
    const stingy = http2.createServer({ settings: { maxConcurrentStreams: 0 } });
    const paths: string[] = [];
    let session: http2.ServerHttp2Session | null = null;
    stingy.on("session", (one) => { session = one; one.on("error", () => {}); });
    stingy.on("stream", (stream, headers) => { paths.push(String(headers[":path"])); stream.respond({ ":status": 200 }); stream.end(); });
    await new Promise<void>((resolve) => stingy.listen(0, "127.0.0.1", resolve));
    process.env.NAVI_TEST_APNS_ORIGINS = `http://127.0.0.1:${(stingy.address() as AddressInfo).port}`;
    const { ApnsClient } = await import("../src/hub/push/apns.js");
    const client = new ApnsClient();
    const key = { keyId: KEY_ID, teamId: TEAM_ID, updatedAt: "1", privateKey: createPrivateKey(p8) };
    const send = (value: string) => client.send(key as never, { environment: "production", token: value, id: "id", collapseId: "id", topic: "dev.navi.mobile", expiresAt: Date.now() + 60_000, payload: "{}" }, async () => true);
    const waiting = () => (client as any).channels.get("production")?.waiting.length;
    const stuck = [send("stuck-1"), send("stuck-2")];
    await until(() => waiting() === 2, "两条都在等名额");
    assert.deepEqual((await Promise.all(stuck)).map((one) => one.kind), ["unreachable", "unreachable"]);
    assert.equal(waiting(), 0, "超时的不留在队里");
    session!.settings({ maxConcurrentStreams: 1 });
    assert.equal((await send("later")).kind, "sent", "同一条连接，给了名额就接着发");
    assert.deepEqual(paths, ["/3/device/later"], "超时的没有再发出去");
    client.close();
    await new Promise<void>((resolve) => stingy.close(() => resolve()));
    step("等苹果的流名额等到超时：从队里出来，不占着，也不会晚了再发");
  }

  // ⑧ 之三：留着数据更新。上一版的队列表没有 key_tag。
  {
    apns.answers.set(token("boss"), { status: 503, reason: "ServiceUnavailable" });
    await notify(hub, adminMachine, [notice({ title: "更新时排着的" })]);
    await until(() => jobs().length === 1, "排着一条");
    await hub.stop();
    assert.equal(jobs().length, 1);
    {
      const db = new DatabaseSync(hubDb);
      db.exec("ALTER TABLE hub_push_jobs DROP COLUMN key_tag");
      db.close();
    }
    apns.answers.clear();
    const [devices, seen] = ["hub_push_devices", "hub_push_seen"].map((table) => rows(hubDb, `SELECT * FROM ${table}`));
    await hub.restart();
    assert.deepEqual([rows(hubDb, "SELECT * FROM hub_push_devices"), rows(hubDb, "SELECT * FROM hub_push_seen")], [devices, seen], "登记和收过的号都在");
    assert.equal((await notify(hub, adminMachine, [notice({ title: "更新后的" })])).status, 200);
    await until(() => apns.delivered(token("boss")).some((one) => one.shown.title === "更新后的"), "更新后照发");
    await sleep(3_000);
    assert.ok(!apns.delivered(token("boss")).some((one) => one.shown.title === "更新时排着的"), "说不清授权的那条不发");

    // 两边的队列表是同一道：缺列就重建，不缺的一行不动。
    const client = createClient({ url: join(scratch, "old-queues.db") });
    await ensureHubPushSchema(client);
    const count = async () => Promise.all(["hub_push_jobs", "hub_local_notices"].map(async (table) => (await client.execute(`SELECT * FROM ${table}`)).rows.length));
    const fill = async () => {
      await client.execute("INSERT INTO hub_push_jobs VALUES ('j', 'n', 'u', 'd', 'f', 'b', 'k', '{}', 0, 0, 0)");
      await client.execute("INSERT INTO hub_local_notices VALUES ('n', 'b', 't', 'e', '{}', 0)");
    };
    await fill();
    await ensureHubPushSchema(client);
    assert.deepEqual(await count(), [1, 1], "列都在的不动");
    await client.execute("ALTER TABLE hub_push_jobs DROP COLUMN key_tag");
    await client.execute("ALTER TABLE hub_local_notices DROP COLUMN entry");
    await ensureHubPushSchema(client);
    assert.deepEqual(await count(), [0, 0], "缺列的重建");
    await fill();
    client.close();
    step("留着数据更新：缺列的队列表重建，登记还在，新的照发");
  }

  // ⑨ 老 Hub、预览实例
  {
    assert.equal((await http(hub.port, "POST", "/_hub/no-such-thing", { body: {} })).status, 404, "Hub 对不认识的 /_hub 地址答 404：老 Hub 就是这样");
    between.mode = "old";
    const seen = local.log().length;
    await fail(`${SECRET}-老 Hub`);
    await until(() => !localQueue().length, "本机丢掉，不重试");
    assert.ok(!/手机通知|Hub 不收|notify/.test(local.log().slice(seen)), "不刷日志");
    between.mode = "pass";
    const before = apns.got.length;
    hubEnv.NAVI_PREVIEW = "1";
    await hub.restart();
    const preview = await test(admin, (await status(admin)).devices[0]!.id);
    assert.ok(!preview.ok && /预览实例/.test(preview.error));
    await notify(hub, adminMachine, [notice()]);
    await sleep(500);
    assert.equal(apns.got.length, before, "预览实例不发");
    step("老 Hub、预览实例");
  }

  // ⑩ 不留痕
  {
    await until(() => !localQueue().length, "本机没有剩的");
    assert.ok(!JSON.stringify(rows(hubDb, "SELECT * FROM hub_push_seen")).includes(SECRET));
    const logs = hub.log() + local.log();
    for (const [what, text] of [["标题", SECRET], ["正文", SECRET_BODY], ["刷屏标题", "刷屏-"], ["令牌", token("prod")], ["私钥", p8Secret], ["推送令牌（JWT）", apns.got[0]!.jwt]]) {
      assert.ok(!logs.includes(text!), `日志里有${what}`);
    }
    assert.ok(!readFileSync(hubDb).includes(p8Secret), "私钥不进库");
    const seen = JSON.stringify(apns.got.map((one) => [one.body, one.headers]));
    for (const text of [SECRET, SECRET_BODY, "书房的 Mac", "task-1", "示范项目"]) assert.ok(!seen.includes(text), `苹果看得到「${text}」`);
    step("内容和密钥不进日志、不留在库里");
  }
  closeDesktop();
  await local.stop();
  await hub.stop();
  console.log("test:hub-push 通过");
} finally {
  await apns.down();
  between.stop();
  cleanup();
}
process.exit(0);
