// 推送中转（docs/hub.md 17.6）：两台真 Hub（一台配了密钥当中转、一台是没有密钥的自建 Hub）+ 真本机 + 中转前面的 TLS + 假 APNs：
//   ① 开关缺省关，配了密钥才开得了，只有管理员能动；没开时每条都答没开；
//   ② 中转的域名上别的一律没有：登录页、管理接口、`/_hub/*`、隧道和 WebSocket 升级；主域名上也没有中转的接口；
//   ③ 没密钥的 Hub：手机问到用哪个中转 → 在中转登记、收验证码 → 凭证交给自己的 Hub → 本机任务失败，手机收到；
//   ④ 中转和苹果看不到明文，中转不存密文，日志里没有令牌、凭证、内容；
//   ⑤ 伪造、改过、过时、重放、签给别的中转的、拿别人凭证的都拒；验证码不对、过期的换不到凭证；
//   ⑥ 手机关通知、换 Hub、自建 Hub 注销之后，旧凭证发不出去；苹果说令牌失效，两边都删；
//   ⑦ 限频：每个令牌、每个来源的验证码，每部手机的通知；太大、乱写的不收；
//   ⑧ 中转断开、答复丢了：恢复后补上，手机只收到一条；
//   ⑨ 停用、关闭、删密钥：自建 Hub 说得清，手机那边是没准备好；恢复以后自己好；关掉中转、连不上都不影响别的；
//   ⑩ 换中转地址：旧登记接着能用，手机照新地址登记以后换过去；自己配了密钥、旧应用、只有令牌的混着来；
//   ⑪ 封法对得上 RFC 9180 附录 A.2.1；久不用的凭证、过了时的号清掉；
//   ⑫ 作废时中转连不上、答复丢了：记着，恢复或者重启以后接着办；晚到的作废伤不到又登记上的那一份。
//
// 跑法：npm -w server run test:hub-push-relay
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PushDeviceView, PushStatus, PushTestResult } from "@navi/shared/hub-push";
import { relayHostOf, type PushRelayView, type RelayUsage } from "@navi/shared/push-relay";
import { seal, sealKeyOf } from "../src/hub/push/seal.js";
import { bearer, bind, cleanup, http, newMachine, scratch, sleep, startHub, type Machine } from "./hub-test-kit.js";
import { bindLocal, startLocalNavi, writeWebRoot } from "./hub-local-kit.js";
import { FakeApns, KEY_ID, newPhone, notice, notify, p8, p8Secret, phone, TEAM_ID, until } from "./hub-push-kit.js";
import { RELAY_MAIN, RelayClient, RelayFront, relayPki, send, signed } from "./hub-relay-kit.js";

const SECRET = "机密标题";
const token = (seed: string) => Buffer.from(seed.padEnd(32, "-")).toString("hex");
const step = (text: string) => console.log(`✓ ${text}`);

// ⑪ 封法（不用起服务，先验）
{
  const der = (raw: string) => Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), Buffer.from(raw, "hex")]);
  const [pkR, pkE, skE] = [
    "4310ee97d88cc1f088a5576c77ab0cf5c3ac797f3d95139c6c84b5429c59662a", "1afa08d3dec047a643885163f1180476fa7ddb54c6a8029ea33f95796bf2ac4a",
    "f4ec9b33b792c372c1d2c2063507b684ef925b8c75a42dbcbf57d63ccd381600",
  ];
  const sealed = seal(Buffer.from("4265617574792069732074727574682c20747275746820626561757479", "hex"), sealKeyOf(Buffer.from(pkR, "hex").toString("base64"))!, {
    info: Buffer.from("4f6465206f6e2061204772656369616e2055726e", "hex"), aad: Buffer.from("436f756e742d30", "hex"),
    ephemeral: {
      publicKey: createPublicKey({ key: der(pkE), format: "der", type: "spki" }),
      privateKey: createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), Buffer.from(skE, "hex")]), format: "der", type: "pkcs8" }),
    },
  });
  assert.equal(sealed.toString("hex"), `${pkE}1c5250d8034ec2b784ba2cfd69dbdb8af406cfe3ff938e131f0def8c8b60b4db21993c62ce81883d2dd1b51a28`);
  const mine = newPhone();
  assert.deepEqual(mine.open(seal(Buffer.from('{"title":"甲"}'), sealKeyOf(mine.sealKey)!).toString("base64")), { title: "甲" });
  assert.throws(() => mine.open(seal(Buffer.from("{}"), sealKeyOf(phone.sealKey)!).toString("base64")), "给别的手机封的解不开");
  assert.equal(relayHostOf("https://navi.example.com:8443"), "push.navi.example.com");
  assert.equal(relayHostOf("http://10.0.0.8:4317"), null, "公网地址是 IP 的当不了中转");
  step("封法和 RFC 9180 附录 A.2.1 一致，只有那部手机解得开");
}

const apns = new FakeApns();
const [front, moved] = [new RelayFront(), new RelayFront()];
try {
  const pki = relayPki();
  const relay = await startHub("relay", { publicUrl: `https://${RELAY_MAIN}`, env: { NAVI_TEST_APNS_ORIGINS: await apns.start() } });
  // 开发机自己的系统代理不插手。
  const own = await startHub("own", { env: { NODE_EXTRA_CA_CERTS: pki.ca, NO_PROXY: ".localhost" } });
  await front.start(pki, relay.port);
  await moved.start(pki, relay.port);
  const direct = new RelayClient(relay.port, apns);
  const [boss, member] = [bearer(relay.adminKey), bearer(own.memberKey)];
  const admin = bearer(own.adminKey);
  const db = (data: string, sql: string, ...args: string[]): any[] => {
    const file = new DatabaseSync(join(data, "navi.db"), { timeout: 5_000 });
    try { return /^SELECT/.test(sql) ? file.prepare(sql).all(...args) : [file.prepare(sql).run(...args)]; } finally { file.close(); }
  };
  const grants = () => db(relay.data, "SELECT * FROM hub_relay_grants");
  const serve = (on: boolean, who = boss) => http(relay.port, "PUT", "/api/hub/push/relay/serving", { headers: who, body: { on } });
  const usage = async (): Promise<RelayUsage> => (await http(relay.port, "GET", "/api/hub/push/relay/usage", { headers: boss })).json();
  const ban = (fingerprint: string, banned: boolean) => http(relay.port, "PUT", `/api/hub/push/relay/hubs/${fingerprint}`, { headers: boss, body: { banned } });
  const status = async (): Promise<PushStatus> => (await http(own.port, "GET", "/api/hub/push", { headers: member })).json();
  const relayView = async (): Promise<PushRelayView> => (await http(own.port, "GET", "/api/hub/push/relay", { headers: admin })).json();
  const patchRelay = (body: object) => http(own.port, "PATCH", "/api/hub/push/relay", { headers: admin, body });
  const register = (body: object) => http(own.port, "POST", "/api/hub/push/devices", { headers: member, body: { environment: "production", name: "iPhone", sealKey: phone.sealKey, ...body } });
  let tests = 0;
  const test = async (id: string): Promise<PushTestResult> => {
    // 一分钟只许 6 条，重启以后从头数。
    if (tests++ % 6 === 5) await own.restart();
    return (await http(own.port, "POST", `/api/hub/push/devices/${id}/test`, { headers: member })).json();
  };
  const failed = async (id: string) => await test(id) as { ok: false; error: string; removed: boolean };
  const jobs = () => db(own.data, "SELECT * FROM hub_push_jobs");
  /** 手机上「打开通知」的那一整套。 */
  const open = async (seed: string, patch: object = {}): Promise<{ device: PushDeviceView; grant: { grant: string; secret: string } }> => {
    const { relay: via } = await status();
    const grant = await direct.grant(token(seed), via!.hub);
    const saved = await register({ relay: { url: via!.url, grant: grant.grant }, ...patch });
    assert.equal(saved.status, 200, saved.text);
    return { device: saved.json(), grant };
  };
  // 别的都做之前先换成本机的中转：缺省的那个地址一次也不去。
  assert.equal((await patchRelay({ url: front.url })).status, 200);

  // ① 开关
  const stranger: Machine = newMachine("relay-stranger");
  {
    const closed = async (what: string) => {
      for (const reply of [await direct.register(token("x"), stranger.publicKey), await direct.hub(signed(stranger, { op: "ping" }))]) {
        assert.deepEqual([reply.status, reply.json().code], [503, "closed"], what);
      }
    };
    await closed("缺省关着");
    assert.equal((await serve(true)).status, 409, "没配密钥开不了");
    assert.equal((await http(relay.port, "PUT", "/api/hub/push/key", { headers: boss, body: { p8, keyId: KEY_ID, teamId: TEAM_ID } })).status, 200);
    await closed("配了密钥也不会自己开");
    const notAdmin = bearer(relay.memberKey);
    assert.equal((await serve(true, notAdmin)).status, 403);
    for (const [method, path] of [["GET", ""], ["PATCH", ""], ["GET", "/usage"], ["PUT", `/hubs/${"a".repeat(64)}`]] as const) {
      assert.equal((await http(relay.port, method, `/api/hub/push/relay${path}`, { headers: notAdmin, body: method === "GET" ? undefined : {} })).status, 403, `成员不能 ${method} ${path}`);
    }
    const on: PushRelayView = (await serve(true)).json();
    assert.deepEqual(on.serving, { on: true, url: `https://push.${RELAY_MAIN}`, sent: 0, failed: 0 });
    assert.equal((await direct.hub(signed(stranger, { op: "ping" }))).status, 200);
    step("开关缺省关，配了密钥、管理员打开才转");
  }

  // ② 这个域名上只有那几条接口
  {
    for (const [method, path] of [
      ["GET", "/"], ["GET", "/hub"], ["GET", "/claim/x"], ["GET", "/api/hub/health"], ["GET", "/api/auth/me"], ["POST", "/api/auth/login"], ["GET", "/api/hub/push"], ["GET", "/api/hub/push/relay"],
      ["PUT", "/api/hub/push/relay/serving"], ["GET", "/api/tasks"], ["POST", "/_hub/notify"], ["POST", "/_hub/bind"], ["GET", "/preview/x/y/z"], ["GET", "/v1/hub"], ["POST", "/v1/hub/"], ["POST", "/v1/x"], ["POST", "/__proto__"],
    ] as const) {
      const reply = await http(relay.port, method, path, { headers: { host: `push.${RELAY_MAIN}`, ...boss }, body: method === "GET" ? undefined : {} });
      assert.deepEqual([reply.status, reply.text], [404, "这个域名只用来转发手机通知。"], `${method} ${path}`);
    }
    for (const [path, protocol] of [["/_hub/tunnel", "navi-tunnel/1"], ["/_hub/tunnel-ws", "websocket"], ["/v1/hub", "websocket"]]) {
      const answer = await new Promise<string>((resolve) => {
        const socket = net.connect(relay.port, "127.0.0.1", () => socket.write(`GET ${path} HTTP/1.1\r\nHost: PUSH.${RELAY_MAIN}.\r\nConnection: Upgrade\r\nUpgrade: ${protocol}\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`));
        socket.once("data", (data) => { resolve(data.toString().split("\r\n")[0]!); socket.destroy(); });
      });
      assert.equal(answer, "HTTP/1.1 404 Not Found", path);
    }
    assert.notEqual((await direct.call("POST", "/v1/hub", signed(stranger, { op: "ping" }), { host: RELAY_MAIN })).text, '{"ok":true}', "主域名上没有中转的接口");
    assert.equal((await http(relay.port, "PATCH", "/api/hub/settings", { headers: boss, body: { previewUrl: `https://push.${RELAY_MAIN}` } })).status, 400, "预览不能占用这个域名");
    step("中转的域名上只有那四条接口");
  }

  // ③ 整条路
  const webRoot = join(scratch, "relay-web");
  writeWebRoot(webRoot, "9.9.9", "relay");
  const local = await startLocalNavi("relay-local", webRoot);
  await bindLocal(local, own.url, (await http(own.port, "POST", "/api/hub/bind-code", { headers: member })).json().code);
  const repo = join(scratch, "relay-repo");
  mkdirSync(repo, { recursive: true });
  const project = (await local.call("POST", "/api/projects", { repoPath: repo, name: "示范项目" })).json();
  await sleep(5_500);
  let first: Awaited<ReturnType<typeof open>>;
  {
    await until(async () => (await status()).ready, "中转打开以后自己好");
    const ready = await status();
    assert.deepEqual([ready.ready, ready.reason, ready.relay?.url, ready.devices], [true, null, front.url, []], "没密钥也是准备好的");
    first = await open("one");
    assert.deepEqual([first.device.current, (await status()).devices.length], [true, 1]);
    const challenge = apns.got.find((one) => one.body.relay)!;
    assert.deepEqual([challenge.body.aps["interruption-level"], challenge.body.aps.sound], ["passive", undefined], "验证码不响");
    assert.deepEqual(await test(first.device.id), { ok: true });
    assert.equal(apns.delivered(token("one")).at(-1)!.shown.body, "测试通知：这部手机收得到");
    const task = (await local.call("POST", "/api/tasks", { projectId: project.id, title: SECRET, body: "正文" })).json();
    await local.call("PATCH", `/api/tasks/${task.id}`, { status: "failed" });
    const got = await until(() => apns.delivered(token("one")).find((one) => one.shown.taskId === task.id), "手机收到");
    assert.equal(got.shown.title, SECRET);
    assert.equal(got.headers["apns-topic"], "dev.navi.mobile");
    // 续一下：不再发验证码。
    const asks = apns.got.filter((one) => one.body.relay).length;
    const renewed = await direct.register(token("one"), ready.relay!.hub, first.grant);
    assert.deepEqual(renewed.json(), { grant: first.grant.grant });
    assert.equal(apns.got.filter((one) => one.body.relay).length, asks);
    step("没有密钥的 Hub：手机登记、测试、本机任务失败，都收得到");
  }

  const machine = newMachine("relay-member");
  await bind(own, own.memberKey, machine, "书房的 Mac");
  const push = (title: string) => notify(own, machine, [notice({ title })]);
  const arrived = (title: string, seed = "one") => apns.delivered(token(seed)).filter((one) => one.shown.title === title).length;

  // ⑤ 伪造、重放、别人的凭证
  {
    const from = apns.got.length;
    const ownKey = (await status()).relay!.hub;
    const hers = await direct.grant(token("hers"), stranger.publicKey);
    const refused = async (what: string, body: Parameters<RelayClient["hub"]>[0], status: number, code: string) => {
      const reply = await direct.hub(body);
      assert.deepEqual([reply.status, reply.json().code], [status, code], what);
    };
    const good = signed(stranger, send(hers.grant));
    await refused("拿别人的凭证", signed(stranger, send(first.grant.grant)), 410, "gone");
    await refused("自称是别人", { ...signed(stranger, send(first.grant.grant)), publicKey: ownKey }, 400, "invalid");
    await refused("改过内容", { ...good, payload: JSON.stringify(send(hers.grant)) }, 400, "invalid");
    await refused("签给别的中转的", signed(stranger, send(hers.grant), { relayHost: "push.elsewhere.example" }), 400, "invalid");
    await refused("过了时间", signed(stranger, send(hers.grant), { ts: Date.now() - 3 * 60_000 }), 400, "clock");
    await refused("没有的凭证", signed(stranger, send("no-such-grant")), 410, "gone");
    await refused("太长", signed(stranger, send(hers.grant, { sealed: "A".repeat(4_096) })), 400, "invalid");
    await refused("不是 base64", signed(stranger, send(hers.grant, { sealed: '","aps":{' })), 400, "invalid");
    await refused("过期的", signed(stranger, send(hers.grant, { expiresAt: Date.now() - 1 })), 422, "refused");
    await refused("请求太大", signed(stranger, { op: "ping", pad: "x".repeat(20_000) }), 400, "invalid");
    await direct.hub(signed(stranger, { op: "drop", grant: first.grant.grant }));
    assert.equal(grants().length, 2, "别人的凭证作废不掉");
    await direct.revoke({ grant: first.grant.grant, secret: hers.secret });
    assert.equal(grants().length, 2, "没有配套的那一半也作废不掉");
    assert.equal(apns.got.length, from + 1, "除了那条验证码，什么都没发给苹果");

    assert.equal((await direct.hub(good)).status, 200);
    await refused("重放", good, 409, "replayed");
    await relay.restart();
    await refused("中转重启之后重放", good, 409, "replayed");
    const again = signed(stranger, JSON.parse(good.payload));
    assert.equal((await direct.hub(again)).status, 200, "同一条再交一次：答成了");
    assert.equal(apns.delivered(token("hers")).filter((one) => one.body.sealed).length, 1, "只发过一次");
    apns.hold = true;
    const same = send(hers.grant);
    const both = [direct.hub(signed(stranger, same)), direct.hub(signed(stranger, same))];
    await until(() => apns.got.some((one) => one.headers["apns-id"] === (same as { id: string }).id), "交给苹果");
    await sleep(200);
    apns.release();
    assert.deepEqual((await Promise.all(both)).map((one) => one.status), [200, 200]);
    assert.equal(apns.got.filter((one) => one.headers["apns-id"] === (same as { id: string }).id).length, 1, "同时来两次也只发一次");

    // 验证码
    const { challenge } = (await direct.register(token("guess"), stranger.publicKey)).json();
    const { code } = (await until(() => apns.got.find((one) => one.body.relay?.challenge === challenge), "验证码")).body.relay;
    const confirm = (body: object) => direct.call("POST", "/v1/phones/confirm", body);
    for (let i = 0; i < 3; i++) assert.equal((await confirm({ challenge, code: "0".repeat(code.length) })).status, 422);
    assert.equal((await confirm({ challenge, code })).status, 410, "猜错三次就作废");
    const { challenge: odd } = (await direct.register(token("odd"), stranger.publicKey)).json();
    assert.equal((await confirm({ challenge: odd, code: "é".repeat(code.length) })).status, 422, "乱写的验证码也只是不对");
    for (const [patch, why] of [[{ token: "xyz" }, "令牌"], [{ environment: "x" }, "环境"], [{ hub: "AAAA" }, "公钥"], [{ topic: "com.example.fork" }, "别的应用"]] as const) {
      assert.equal((await direct.register(token("y"), stranger.publicKey, patch)).status, 400, why);
    }
    assert.match((await direct.register(token("y"), stranger.publicKey, { topic: "com.example.fork" })).json().error, /自己的苹果推送密钥/);
    step("伪造、改过、过时、重放、拿别人凭证的都拒；同一条只发一次；验证码猜不出来");

    // ⑥ 作废
    await direct.revoke(hers);
    await refused("手机关了通知", signed(stranger, send(hers.grant)), 410, "gone");
    await direct.grant(token("one"), stranger.publicKey);
    const gone = await failed(first.device.id);
    assert.ok(gone.removed && /失效/.test(gone.error), `换了 Hub 登记，原来那台发不了：${JSON.stringify(gone)}`);
    assert.equal((await status()).devices.length, 0);
    first = await open("one");
    const { device: left, grant: leaving } = await open("leaving");
    await http(own.port, "DELETE", `/api/hub/push/devices/${left.id}`, { headers: member });
    await until(() => !grants().some((one) => one.id === leaving.grant), "自建 Hub 注销：中转那边也没了");
    const { device: dying, grant: dead } = await open("dying");
    apns.answers.set(token("dying"), { status: 410, reason: "Unregistered", timestamp: Date.now() - 60_000 });
    assert.equal((await failed(dying.id)).removed, false);
    assert.ok(grants().some((one) => one.id === dead.grant), "失效那一刻之后又登记过的，留着");
    apns.answers.set(token("dying"), { status: 410, reason: "Unregistered", timestamp: Date.now() + 1_000 });
    assert.equal((await failed(dying.id)).removed, true);
    assert.ok(!grants().some((one) => one.id === dead.grant), "令牌失效：两边都删");
    apns.answers.clear();
    await until(() => !db(own.data, "SELECT * FROM hub_push_releases WHERE due_at IS NOT NULL").length, "不要的都告诉过中转了");
    step("关通知、换 Hub、注销、令牌失效以后，旧凭证发不出去");
  }

  // ⑧ 断开与补发
  {
    front.mode = "down";
    await push("断开时的");
    await until(() => jobs()[0]?.attempts >= 1, "没发成，排着");
    const cut = await failed(first.device.id);
    assert.ok(!cut.removed && /暂时连不上推送中转/.test(cut.error), cut.error);
    assert.equal((await status()).ready, true, "暂时连不上：手机那边照旧");
    assert.match((await relayView()).problem!, /暂时连不上/);
    front.mode = "pass";
    await until(() => arrived("断开时的") === 1, "恢复后补上", 45_000);
    front.mode = "lost";
    await push("答复丢了的");
    await until(() => jobs()[0]?.attempts >= 1, "没收到答复，排着");
    assert.equal(arrived("答复丢了的"), 1, "其实发出去了");
    front.mode = "pass";
    await until(() => !jobs().length, "重试", 45_000);
    await sleep(300);
    assert.equal(arrived("答复丢了的"), 1, "手机只收到一条");
    assert.equal(own.log().split("暂时连不上推送中转").length - 1, 1, "同一句不刷日志");
    assert.equal((await http(own.port, "GET", "/api/hub/machines", { headers: member })).status, 200);
    step("中转断开、答复丢了：恢复后补上，不重复");
  }

  // ⑫ 作废没办成
  {
    const known = (grant: string) => grants().some((one) => one.id === grant);
    const owed = (grant: string) => db(own.data, "SELECT * FROM hub_push_releases WHERE grant_id = ?", grant)[0];
    const leave = (id: string) => http(own.port, "DELETE", `/api/hub/push/devices/${id}`, { headers: member });
    front.mode = "down";
    const cut = await open("cut");
    assert.equal((await leave(cut.device.id)).status, 200, "中转连不上，手机照样注销得掉");
    await until(() => owed(cut.grant.grant)?.attempts >= 1, "没办成，记着");
    assert.ok(known(cut.grant.grant));
    await own.restart();
    front.mode = "pass";
    await until(() => !known(cut.grant.grant), "重启、恢复以后接着作废", 45_000);
    await until(() => owed(cut.grant.grant).due_at === null, "办成了就不再去");

    // 注销的答复丢了，手机不知道，拿着原来那一份又来登记。
    front.mode = "down";
    const late = await open("late");
    await leave(late.device.id);
    await until(() => owed(late.grant.grant)?.attempts >= 1, "没办成，记着");
    const { relay: via } = await status();
    assert.deepEqual((await direct.register(token("late"), via!.hub, late.grant)).json(), { grant: late.grant.grant }, "中转还认它");
    const again = await register({ relay: { url: via!.url, grant: late.grant.grant } });
    assert.deepEqual([again.status, again.json().code], [409, "grant_released"], "放弃过的不收");
    const renewed = await open("late");
    assert.notEqual(renewed.grant.grant, late.grant.grant);
    front.mode = "pass";
    await until(() => owed(late.grant.grant).due_at === null, "晚到的作废", 45_000);
    assert.ok(known(renewed.grant.grant), "新的那份还在");
    assert.deepEqual(await test(renewed.device.id), { ok: true });

    // 换成新的一份，原来那份也要作废。
    const other = await direct.grant(token("late-2"), via!.hub);
    front.mode = "down";
    assert.equal((await register({ relay: { url: via!.url, grant: other.grant }, replaces: renewed.device.id })).status, 200);
    await until(() => owed(renewed.grant.grant)?.attempts >= 1, "没办成，记着");
    front.mode = "pass";
    await until(() => !known(renewed.grant.grant), "换下来的作废", 45_000);
    assert.ok(known(other.grant));
    await leave(renewed.device.id);
    await until(() => !known(other.grant), "注销");
    step("作废时中转连不上：记着，恢复、重启以后办成；晚到的作废伤不到新的登记");
  }

  // ⑨ 停用、关闭、密钥出问题
  {
    const ownPrint = grants().find((one) => one.token === token("one")).hub;
    await ban(ownPrint, true);
    const banned = await failed(first.device.id);
    assert.ok(!banned.removed && /停用了这台 Hub/.test(banned.error), banned.error);
    const told = await status();
    assert.deepEqual([told.ready, told.reason, told.detail], [false, "relay_refused", "推送中转停用了这台 Hub"]);
    assert.equal((await direct.register(token("z"), told.relay!.hub)).json().code, "banned", "手机也登记不到它名下");
    assert.ok((await usage()).hubs.find((one) => one.fingerprint === ownPrint)!.banned);
    await ban(ownPrint, false);
    await until(async () => (await status()).ready, "恢复以后自己好");
    assert.deepEqual(await test(first.device.id), { ok: true });

    await serve(false);
    await push("关着的时候");
    await until(() => jobs()[0]?.attempts >= 1, "排着");
    assert.match((await failed(first.device.id)).error, /现在没有开/);
    assert.equal((await status()).reason, "relay_refused");
    await serve(true);
    await until(() => arrived("关着的时候") === 1, "打开以后补上", 45_000);
    assert.equal((await status()).ready, true, "发成一次就清掉");

    apns.all = { status: 403, reason: "InvalidProviderToken" };
    assert.match((await failed(first.device.id)).error, /密钥出了问题/);
    assert.match((await http(relay.port, "GET", "/api/hub/push/key", { headers: boss })).json().problem, /不认这把密钥/, "中转的管理员看得到");
    apns.all = null;
    assert.deepEqual(await test(first.device.id), { ok: true });

    // 到了苹果的门口再停用：不发。
    await relay.restart();
    apns.hold = true;
    const waiting = [push("占着的"), sleep(300).then(() => push("在等的"))];
    await until(() => apns.got.some((one) => one.shown.title === "占着的"), "头一条占住");
    await Promise.all(waiting);
    await sleep(700);
    await ban(ownPrint, true);
    apns.release();
    await sleep(1_000);
    assert.ok(!apns.got.some((one) => one.shown.title === "在等的"), "停用以后，在等名额的那条不再发");
    await ban(ownPrint, false);
    await http(relay.port, "DELETE", "/api/hub/push/key", { headers: boss });
    await http(relay.port, "PUT", "/api/hub/push/key", { headers: boss, body: { p8, keyId: KEY_ID, teamId: TEAM_ID } });
    assert.equal((await direct.hub(signed(stranger, { op: "ping" }))).json().code, "closed", "删过密钥：要重新打开");
    await serve(true);
    const totals = await usage();
    assert.ok(totals.reasons.some((one) => one.code === "banned") && totals.reasons.some((one) => one.code === "key") && totals.reasons.some((one) => one.code === "gone"), JSON.stringify(totals));
    const mine = totals.hubs.find((one) => one.fingerprint === ownPrint)!;
    assert.ok(mine.sent > 3 && mine.failed > 1 && mine.phones === 1 && !mine.banned, JSON.stringify(mine));
    step("停用、关闭、密钥出问题：自建 Hub 说得清，恢复以后自己好；中转看得到总量和失败");
  }

  // ⑩ 换地址、换路、旧应用
  {
    for (const url of ["http://push.example.com", "https://push.example.com/x", "https://u:p@push.example.com", "乱写"]) assert.equal((await patchRelay({ url })).status, 400, url);
    assert.equal((await patchRelay({ url: moved.url })).status, 200);
    const after = await status();
    assert.deepEqual([after.relay!.url, after.devices[0]!.current], [moved.url, false], "手机看得出要换");
    await push("换地址以后、手机还没来");
    await until(() => arrived("换地址以后、手机还没来") === 1, "旧登记接着能用");
    assert.equal((await register({ relay: { url: front.url, grant: first.grant.grant } })).status, 409, "照旧地址登记的不收");
    const next = await open("one", { replaces: first.device.id });
    assert.deepEqual([next.device.id, next.device.current, (await status()).devices.length], [first.device.id, true, 1]);
    const seen = moved.bodies.length;
    assert.deepEqual(await test(next.device.id), { ok: true });
    assert.ok(moved.bodies.length > seen, "走的是新地址");

    const old = await http(own.port, "POST", "/api/hub/push/devices", { headers: member, body: { token: token("old"), environment: "production", name: "旧应用" } });
    assert.equal(old.status, 409);
    assert.match(old.json().error, /更新/);
    await patchRelay({ enabled: false });
    assert.deepEqual([(await status()).reason, (await status()).relay], ["unconfigured", null]);
    assert.match((await failed(next.device.id)).error, /关掉了/);
    assert.deepEqual((await notify(own, machine, [])).json(), { ok: true, wanted: false }, "没有路就不要内容");
    await patchRelay({ enabled: true });

    // 自己配了密钥：手机该换成直接登记，换之前还从中转走。
    await http(own.port, "PUT", "/api/hub/push/key", { headers: admin, body: { p8, keyId: KEY_ID, teamId: TEAM_ID } });
    const direct2 = await status();
    assert.deepEqual([direct2.ready, direct2.relay, direct2.devices[0]!.current], [true, null, false]);
    assert.deepEqual(await test(next.device.id), { ok: true });
    await http(own.port, "DELETE", "/api/hub/push/key", { headers: admin });
    assert.equal((await status()).devices[0]!.current, true);
    first = next;
    step("换中转地址、关掉中转、换成自己的密钥、旧应用：都接得上");
  }

  // ⑦ 限频
  {
    for (let i = 0; i < 5; i++) assert.equal((await direct.register(token("often"), stranger.publicKey, {}, `192.0.2.${i}`)).status, 200);
    const often = await direct.register(token("often"), stranger.publicKey, {}, "192.0.2.99");
    assert.equal(often.status, 429);
    assert.ok(often.json().retryAfter > 500, "说得出多久以后再来");
    // 同一个 IPv6 /64 里换着地址来，也是一家。
    const many = await Promise.all(Array.from({ length: 31 }, (_, i) => direct.register(token(`many-${i}`), stranger.publicKey, {}, `2001:db8:0:1::${i + 1}`)));
    assert.equal(many.filter((one) => one.status === 429).length, 1);
    assert.equal((await direct.register(token("many-x"), stranger.publicKey, {}, "2001:db8:0:2::1")).status, 200, "别家不受影响");

    const hers = await direct.grant(token("flood"), stranger.publicKey);
    for (let i = 0; i < 60; i++) assert.equal((await direct.hub(signed(stranger, send(hers.grant)))).status, 200);
    const over = await direct.hub(signed(stranger, send(hers.grant)));
    assert.deepEqual([over.status, over.json().code], [429, "limited"]);
    assert.equal(apns.delivered(token("flood")).filter((one) => one.body.sealed).length, 60);
    assert.deepEqual(await test(first.device.id), { ok: true }, "不耽误别人");
    step("限频：每个令牌、每个来源、每部手机");
  }

  // ⑪ 久不用的清掉
  {
    db(relay.data, "UPDATE hub_relay_grants SET registered_at = 1, used_at = 1 WHERE token = ?", token("flood"));
    db(relay.data, "INSERT INTO hub_relay_counts VALUES ('2020-01-01', '', 'sent', 1)");
    db(relay.data, "INSERT INTO hub_relay_used VALUES ('old', 'old', 1)");
    await relay.restart();
    await until(() => !grants().some((one) => one.token === token("flood")) && !db(relay.data, "SELECT * FROM hub_relay_counts WHERE day = '2020-01-01'").length, "清掉");
    await until(() => !db(relay.data, "SELECT * FROM hub_relay_used WHERE id = 'old'").length, "没有新来的，过了时的号也清掉");
    assert.ok(grants().some((one) => one.token === token("one")), "在用的留着");
  }

  // ④ 看不到、不留痕
  {
    const passed = [...front.bodies, ...moved.bodies].join("\n");
    assert.ok(passed.length > 1_000);
    const seen = `${passed}\n${JSON.stringify(apns.got.map((one) => [one.body, one.headers]))}`;
    for (const text of [SECRET, "断开时的", "测试通知", "示范项目", "书房的 Mac"]) assert.ok(!seen.includes(text), `中转或者苹果看得到「${text}」`);
    assert.ok(!passed.includes(token("one")), "苹果的令牌不经自建 Hub");
    assert.ok(!db(own.data, "SELECT token FROM hub_push_devices").some((one) => one.token === token("one")), "自建 Hub 手上没有苹果的令牌");
    const sealed = apns.delivered(token("one")).filter((one) => one.body.sealed).map((one) => one.body.sealed.slice(0, 60) as string);
    // 连 WAL 一起看。
    const disk = Buffer.concat(readdirSync(relay.data).filter((name) => name.startsWith("navi.db")).map((name) => readFileSync(join(relay.data, name)))).toString("latin1");
    assert.ok(disk.includes(token("one")), "对照：登记在库里");
    assert.ok(sealed.length > 5 && sealed.every((one) => !disk.includes(one)), "密文不落中转的库");
    assert.ok(!disk.includes(first.grant.secret), "只存哈希");
    const logs = relay.log() + own.log() + local.log();
    for (const [what, text] of [["标题", SECRET], ["令牌", token("one")], ["凭证", first.grant.grant], ["配套的那一半", first.grant.secret], ["密文", sealed[0]!], ["私钥", p8Secret]]) assert.ok(!logs.includes(text!), `日志里有${what}`);
    step("中转和苹果看不到明文，密文不落库，日志不留令牌、凭证、内容");
  }
  await local.stop();
  await own.stop();
  await relay.stop();
  console.log("test:hub-push-relay 通过");
} finally {
  await apns.down();
  front.stop();
  moved.stop();
  cleanup();
}
process.exit(0);
