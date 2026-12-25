// 一个账号绑多台本机（docs/hub.md 6.7）：真 Hub（navi serve）+ 三台假本机（张三的公司、家里两台，李四的一台）。
//
//   · 两台同时在线，读、写、事件流各到各的；编号这个参数到不了本机，其余参数原样到；
//   · 接口不猜：没带编号读写都 409；编号是别人的机器、不存在、空的、带了两个不一样的，全都 409 而且说同一句话；
//     哪台本机都没收到这些请求；
//   · 机器列表接口只列自己的；auth/state 的 hub 段说得出是哪台、挑没挑出来；
//   · 页面有默认：选机器页（原地址留着、只补编号）→ 打开一台记住它 → 不带编号再来跳过去；编号对不上 404 说清楚；
//     `//别处` 跳不出站；
//   · 一个绑定码绑成了没有只看它自己：别处先绑好的、换了新码的、绑完又解的都不算，别人问不到；
//   · 改名：各处跟着换，清空用回电脑自己报的；只有机主能改；同一个人重绑名字还在，换了账号不带过去；
//   · 旧库升级：服务和管理命令同时补列，两边都成；真的加不上照样报错；
//   · 重名、没报名字的：各处带上编号分得清；不重名的不带；
//   · 两台前端不一样：页面各发各的、盖着自己的编号，文件全都同名、内容不同，从页面到入口、懒加载、样式里的字体一路
//     都在自己那一份里；没写明是哪一份又说不清是谁来要的，404 不乱给；
//   · 老前端（不会带编号）：名下一台照发，多台时说那台要升级；
//   · 一台重连、离线、解绑都不影响另一台；命令行解绑时名下多台要说清是哪台；停用账号两台都断；换绑到别的账号。
//
// 跑法：npm -w server run test:hub-machines
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubMachineId, withHubMachine } from "@navi/shared/hub";
import { createClient, type Client, type InStatement } from "../src/db/node-sqlite-client.js";
import { ensureHubSchema } from "../src/db/schema-hub.js";
import { bearer, bind, cleanup, fixture, http, navi, newMachine, redeem, sleep, sse, startHub, startLocal, writeBundle, type Hub, type Local, type Reply } from "./hub-test-kit.js";

async function until<T>(label: string, timeoutMs: number, probe: () => Promise<T | null | undefined | false>): Promise<T> {
  const started = Date.now();
  for (;;) {
    const hit = await probe().catch(() => null);
    if (hit) return hit;
    assert.ok(Date.now() - started < timeoutMs, `${timeoutMs}ms 内没等到：${label}`);
    await sleep(100);
  }
}

const dropsSince = (local: Local, since: number): number => local.events.filter((e) => e.ev === "disconnected" && e.t > since).length;
const titleOf = (page: Reply): string => /<title>([^<]*)<\/title>/.exec(page.text)?.[1] ?? "";
const linksOf = (page: Reply): string[] => [...page.text.matchAll(/<li><a href="([^"]+)"/g)].map((m) => m[1]!.replaceAll("&amp;", "&"));

// ── 旧库升级：几个连接同时补列 ─────────────────────────────
{
  const OLD = "CREATE TABLE hub_bind_codes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, code_hash TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT);"
    + "CREATE TABLE hub_bindings (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, fingerprint TEXT NOT NULL, public_key TEXT NOT NULL, machine_name TEXT NOT NULL DEFAULT '', bound_at TEXT NOT NULL, last_seen_at TEXT, last_version TEXT, last_web_hash TEXT);"
    + "INSERT INTO hub_bindings (id, user_id, fingerprint, public_key, machine_name, bound_at) VALUES ('b1', 'u1', 'f1', 'k1', '公司 Mac', '2026-12-20')";
  const dir = mkdtempSync(join(tmpdir(), "navi-hub-schema-"));
  const open = (name: string) => createClient({ url: join(dir, name) });
  const clients = [open("old.db"), open("old.db"), open("old.db")];
  const broken = open("broken.db");
  try {
    await clients[0]!.executeMultiple(OLD);
    await Promise.all(clients.map(ensureHubSchema));
    const columns = (await clients[0]!.execute("PRAGMA table_info(hub_bind_codes)")).rows.map((row) => row.name);
    assert.equal(columns.filter((name) => name === "binding_id").length, 1);
    const kept = (await clients[0]!.execute("SELECT machine_name, custom_name FROM hub_bindings")).rows[0]!;
    assert.deepEqual([kept.machine_name, kept.custom_name], ["公司 Mac", ""], "已经绑着的还叫原来的名字");

    await broken.executeMultiple(OLD);
    const failing = {
      executeMultiple: (sql: string) => broken.executeMultiple(sql),
      execute: async (stmt: InStatement) => {
        if (String(stmt).startsWith("ALTER")) throw new Error("disk I/O error");
        return broken.execute(stmt);
      },
    } as Client;
    await assert.rejects(ensureHubSchema(failing), /disk I\/O error/, "列没加上就得报出来");
  } finally {
    for (const client of [...clients, broken]) client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

let hub: Hub | null = null;
try {
  hub = await startHub("machines");
  const { port, data, url: hubUrl } = hub;
  const zhang = bearer(hub.adminKey);
  const li = bearer(hub.memberKey);

  // 两台版本不同；文件故意全都同名、内容不同 —— 按文件名猜会猜错的那种。
  const SHARED_ASSET = "assets/lazy.js";
  const sharedNames = (marker: string) => ({
    "assets/main.js": `import "./lazy.js"; // ${marker}\n`, [SHARED_ASSET]: `// ${marker}\n`,
    "assets/main.css": `@font-face{src:url(/assets/font.woff2)}/* ${marker} */\n`, "assets/font.woff2": marker,
  });
  const office = fixture("office", "0.6.0", "office-060", "assets/main.js", true, { ...sharedNames("office-060"), "assets/only-office.js": "// office-060\n" });
  const house = fixture("house", "0.6.1", "house-061", "assets/main.js", true, sharedNames("house-061"));
  const old = fixture("old", "0.5.0", "old-050", undefined, false);
  for (const [name, one] of Object.entries({ office, house, old })) {
    const imported = navi(data, ["hub", "import-web", writeBundle(name, one.signed)]);
    assert.equal(imported.status, 0, imported.out);
  }

  const machineA = newMachine("machines-a");
  const machineB = newMachine("machines-b");
  const machineC = newMachine("machines-c");
  const printA = await bind(hub, hub.adminKey, machineA, "公司 Mac");
  const printB = await bind(hub, hub.adminKey, machineB, "家里 PC");
  const printC = await bind(hub, hub.memberKey, machineC, "李四的本");
  const [idA, idB, idC] = [printA, printB, printC].map(hubMachineId) as [string, string, string];

  const get = (path: string, who = zhang, headers: Record<string, string> = {}) => http(port, "GET", path, { headers: { ...who, ...headers } });
  const on = (id: string, path: string) => withHubMachine(path, id);

  // 还没有一台连上来过：列表照列，页面说得出是哪台不在线。
  {
    const list = (await get("/api/hub/machines")).json();
    assert.deepEqual(list.map((m: any) => [m.id, m.name, m.online, m.lastSeenAt, m.version]), [[idA, "公司 Mac", false, null, null], [idB, "家里 PC", false, null, null]]);
    const page = await get("/");
    assert.equal(titleOf(page), "打开哪台电脑？");
    assert.match(page.text, /还没连上来过/);
    assert.ok(!page.text.includes("<small>"), "不重名就不写编号");
  }

  // 两台重名、两台没报名字：列表和离线页都带上编号（离线页底下只列别的电脑，也要对着名下全部看重不重名）。
  {
    const others = [];
    for (const [key, name] of [["machines-d", "公司 Mac"], ["machines-e", ""], ["machines-f", " "]] as const) others.push(await bind(hub, hub.adminKey, newMachine(key), name));
    const [idD, idE, idF] = others.map(hubMachineId) as [string, string, string];
    assert.deepEqual((await get("/api/hub/machines")).json().map((m: any) => m.name), ["公司 Mac", "家里 PC", "公司 Mac", "没有名字的电脑", "没有名字的电脑"]);
    const page = await get("/");
    const listed = (from: Reply) => [...from.text.matchAll(/<li><a [^>]*>([^<]*)(?: <small>([^<]*)<\/small>)?<\/a>/g)].map((m) => [m[1], m[2] ?? null]);
    assert.deepEqual(listed(page), [["公司 Mac", idA], ["家里 PC", null], ["公司 Mac", idD], ["没有名字的电脑", idE], ["没有名字的电脑", idF]]);
    const offline = await get(on(idA, "/"));
    assert.equal(titleOf(offline), `「公司 Mac（${idA}）」上的 Navi 不在线`);
    assert.deepEqual(listed(offline)[1], ["公司 Mac", idD], "同名的那台单独列在底下也带编号");
    assert.equal(titleOf(await get(on(idB, "/"))), "「家里 PC」上的 Navi 不在线");
    for (const fingerprint of others) assert.equal((await http(port, "DELETE", `/api/hub/bindings/${fingerprint}`, { headers: zhang })).status, 200);
  }

  // 改名：列表、页面、管理员的绑定记录、命令行都换成新名字；清空用回自己报的。
  {
    const machine = newMachine("machines-rename");
    const print = await bind(hub, hub.adminKey, machine, "192.168.1.99");
    const rename = (name: unknown, who = zhang) => http(port, "PATCH", `/api/hub/bindings/${print}`, { headers: who, body: { name } });
    const shown = async (key = zhang) => (await get("/api/hub/machines", key)).json().find((m: any) => m.fingerprint === print);
    const renamed = await rename("  书房的\n MacBook  ");
    assert.equal(renamed.status, 200, renamed.text);
    assert.deepEqual([renamed.json().name, renamed.json().reportedName], ["书房的 MacBook", "192.168.1.99"]);
    assert.equal((await shown()).name, "书房的 MacBook");
    assert.equal(titleOf(await get(on(hubMachineId(print), "/"))), "「书房的 MacBook」上的 Navi 不在线");
    assert.equal((await get(on(hubMachineId(print), "/api/auth/state"))).json().hub.machine.name, "书房的 MacBook");
    assert.equal((await get("/api/hub/bindings")).json().find((b: any) => b.fingerprint === print).machineName, "书房的 MacBook");
    assert.ok(navi(data, ["hub", "bindings"]).out.includes("书房的 MacBook"));

    assert.equal((await rename("李四改的", li)).status, 404, "别人的改不了，也不说它在不在");
    for (const bad of [undefined, 3, "长".repeat(61)]) assert.equal((await rename(bad)).status, 400);
    assert.equal((await rename("公司 Mac")).status, 200, "可以重名，靠编号分");
    assert.match((await get("/")).text, new RegExp(`公司 Mac <small>${hubMachineId(print)}</small>`));
    assert.equal((await rename("书房的 MacBook")).status, 200);

    await bind(hub, hub.adminKey, machine, "fjhdeMac-mini.local");
    assert.deepEqual([(await shown()).name, (await shown()).reportedName], ["书房的 MacBook", "fjhdeMac-mini.local"], "同一个人重绑，名字还在");
    assert.equal((await rename(" ")).json().name, "fjhdeMac-mini.local", "清空用回电脑自己报的");
    assert.equal((await rename("书房的 MacBook")).status, 200);
    await bind(hub, hub.memberKey, machine, "fjhdeMac-mini.local");
    assert.equal((await shown(li)).name, "fjhdeMac-mini.local", "换了账号，前一个人起的名字不带过去");
    assert.equal((await rename("张三改的")).status, 404, "不在自己名下了，管理员也改不了");
    assert.equal((await http(port, "DELETE", `/api/hub/bindings/${print}`, { headers: li })).status, 200);
  }

  // 绑定码绑成了没有，只认这个码自己换来的那一条：名下多出来的一台可能是拿别的码绑的。
  {
    const mint = async () => (await http(port, "POST", "/api/hub/bind-code", { headers: zhang })).json();
    const asked = async (id: string, who = zhang) => { const reply = await get(`/api/hub/bind-code/${id}`, who); return reply.status === 200 ? reply.json() : reply.status; };
    const [first, second] = [newMachine("machines-code-1"), newMachine("machines-code-2")];
    const elsewhere = await mint();
    const printFirst = await redeem(hub, elsewhere.code, first, "别处绑的");
    const mine = await mint();
    assert.deepEqual(await asked(mine.id), { state: "waiting" }, "别处刚绑好一台，这个码还没人用");
    assert.equal((await asked(elsewhere.id)).machine.id, hubMachineId(printFirst), "后来又拿了新码，不影响已经绑成的那个");
    assert.equal(await asked(mine.id, li), 404, "别人的码问不到");
    const printSecond = await redeem(hub, mine.code, second, "实验室");
    const bound = await asked(mine.id);
    assert.deepEqual([bound.state, bound.machine.id, bound.machine.name], ["bound", hubMachineId(printSecond), "实验室"]);
    const replaced = await mint();
    await mint();
    assert.deepEqual(await asked(replaced.id), { state: "void" }, "又拿了一个，前一个作废");
    for (const print of [printFirst, printSecond]) assert.equal((await http(port, "DELETE", `/api/hub/bindings/${print}`, { headers: zhang })).status, 200);
    assert.deepEqual(await asked(mine.id), { state: "void" }, "绑成之后又解绑了");
  }

  const start = (name: string, machine: typeof machineA, one: typeof office) =>
    startLocal({ hubUrl, machine, name, version: one.manifest.version, webHash: one.manifest.webHash, transport: "upgrade" });
  let localA = start("a", machineA, office);
  const localB = start("b", machineB, house);
  const localC = start("c", machineC, house);
  for (const local of [localA, localB, localC]) await local.waitFor((e) => e.ev === "connected", 20_000, "连上");

  // ── 两台同时在线，各到各的 ─────────────────────────────────────────────────────
  {
    const [a, b] = await Promise.all([get(on(idA, "/api/health")), get(on(idB, "/api/health"))]);
    assert.equal(a.json().local, "a");
    assert.equal(b.json().local, "b");
    const echoed = (await get(on(idB, "/api/headers?project=p%201&task=t"))).json();
    assert.equal(echoed.local, "b");
    assert.equal(echoed.url, "/api/headers?project=p%201&task=t", "编号在 Hub 就用掉了，别的参数一个字不动");
    assert.equal((await get(`/api/headers?machine=${idA}&x=1`)).json().url, "/api/headers?x=1");
    const wrote = await http(port, "POST", on(idA, "/api/echo"), { headers: zhang, body: "写到 A" });
    assert.equal(wrote.status, 200, wrote.text);

    // 事件流也按编号：两条同时开着，各开在各的本机上。
    const seen: Record<string, number> = { a: 0, b: 0 };
    const stops = [sse(port, on(idA, "/api/events?every=50"), zhang, () => { seen.a!++; }), sse(port, on(idB, "/api/events?every=50"), zhang, () => { seen.b!++; })];
    await until("两条事件流都有推送", 5_000, async () => seen.a! > 2 && seen.b! > 2);
    for (const id of [idA, idB]) assert.equal((await get(on(id, "/api/health"))).json().openSse, 1, "每台本机上各一条");
    for (const stop of stops) stop();
    await until("关掉后两台都放开", 5_000, async () => (await get(on(idA, "/api/health"))).json().openSse === 0 && (await get(on(idB, "/api/health"))).json().openSse === 0);
  }

  // ── 接口不猜 ───────────────────────────────────────────────────────────────────
  {
    const refused = async (path: string, kind: string, who = zhang) => {
      const replies = [await get(path, who), await http(port, "POST", path, { headers: who, body: { x: 1 } }), await http(port, "DELETE", path, { headers: who })];
      for (const reply of replies) {
        assert.equal(reply.status, 409, `${path} 该拒：${reply.status} ${reply.text}`);
        assert.equal(reply.json().hubMachine, kind);
      }
      return replies[0]!.json().error as string;
    };
    assert.match(await refused("/api/headers", "unspecified"), /没说是哪一台/);
    assert.equal((await get("/api/health")).status, 409, "health 也不猜");
    // 打开过页面、记着「上次看的那台」也不算数：那只管打开页面。
    assert.equal((await get("/api/headers", zhang, { cookie: `navi_hub_machine=${idA}` })).status, 409);
    // 来处（Referer）里有编号也不算数。
    assert.equal((await get("/api/headers", zhang, { referer: `${hubUrl}/?machine=${idA}` })).status, 409);

    const said = new Set<string>();
    for (const wrong of [`machine=${idC}`, "machine=00000000", "machine=", `machine=${idA}&machine=${idB}`, `machine=${printA}`]) said.add(await refused(`/api/headers?${wrong}`, "unknown"));
    assert.equal(said.size, 1, `别人的机器和不存在的机器说的是同一句话：${[...said]}`);
    await refused(`/api/headers?machine=${idA}`, "unknown", li);
    // 只有一台的人：不带编号照常，带错了不退回他那一台。
    assert.equal((await get("/api/health", li)).json().local, "c");
    assert.equal((await get(on(idB, "/api/health"), li)).status, 409);
  }

  // ── 机器列表、auth/state ──────────────────────────────────────────────────────
  {
    assert.equal((await http(port, "GET", "/api/hub/machines")).status, 401);
    const mine = (await get("/api/hub/machines")).json();
    assert.deepEqual(mine.map((m: any) => [m.id, m.fingerprint, m.name, m.online, m.version]), [[idA, printA, "公司 Mac", true, "0.6.0"], [idB, printB, "家里 PC", true, "0.6.1"]], "只列自己的，先绑的在前");
    for (const m of mine) {
      assert.ok(Date.parse(m.lastSeenAt) && Date.parse(m.boundAt));
      assert.match(m.shortFingerprint, /^[0-9A-F]{4}/);
    }
    assert.deepEqual((await get("/api/hub/machines", li)).json().map((m: any) => m.id), [idC]);

    const hubState = async (path: string) => (await get(path)).json().hub;
    const picked = await hubState(on(idB, "/api/auth/state"));
    assert.equal(picked.pick, "ok");
    assert.deepEqual(picked.machine, { id: idB, name: "家里 PC" });
    assert.equal(picked.online, true);
    for (const [path, pick] of [["/api/auth/state", "unspecified"], [on(idC, "/api/auth/state"), "unknown"]] as const) {
      const state = await hubState(path);
      assert.equal(state.pick, pick);
      assert.equal(state.machine, null);
      assert.equal(state.bound, true);
      assert.equal(state.online, false);
    }
  }

  // ── 打开页面：选一台 → 记住 → 默认跳过去 ───────────────────────────────────────────
  const metaOf = (page: Reply) => /<meta name="navi-hub-machine" content="([^"]*)">/.exec(page.text)?.[1] ?? null;
  {
    const choose = await get("/?project=p1&task=t1");
    assert.equal(choose.status, 200);
    assert.equal(titleOf(choose), "打开哪台电脑？");
    assert.deepEqual(linksOf(choose), [`/?project=p1&task=t1&machine=${idA}`, `/?project=p1&task=t1&machine=${idB}`], "原来的地址留着，只补编号");
    assert.ok(choose.text.includes("公司 Mac") && choose.text.includes("家里 PC") && !choose.text.includes("李四的本"));
    assert.equal(choose.headers["set-cookie"], undefined, "还没打开哪一台，不记");

    const opened = await get(on(idB, "/?project=p1"));
    assert.equal(titleOf(opened), "Navi house-061");
    assert.equal(metaOf(opened), idB);
    const cookie = String(opened.headers["set-cookie"]);
    assert.match(cookie, new RegExp(`navi_hub_machine=${idB};.*HttpOnly.*SameSite=Lax`));
    const last = { cookie: cookie.split(";")[0]! };

    const back = await get("/projects/x?view=diff", zhang, last);
    assert.equal(back.status, 302);
    assert.equal(back.headers.location, `/projects/x?view=diff&machine=${idB}`);
    const outward = await get("//evil.example/x", zhang, last);
    assert.equal(outward.headers.location, `/evil.example/x?machine=${idB}`, "跳不出这个站");
    // 网址说了是哪台就听网址的，记着的那台不插手。
    assert.equal(metaOf(await get(on(idA, "/"), zhang, last)), idA);
    // 记着的那台不在自己名下（换了人登录、解绑了）：当没记过。
    assert.equal(titleOf(await get("/", zhang, { cookie: `navi_hub_machine=${idC}` })), "打开哪台电脑？");

    const stranger = await get(on(idC, "/?project=p1"), zhang, last);
    assert.equal(stranger.status, 404);
    assert.equal(titleOf(stranger), "这台电脑不在你的账号名下");
    assert.deepEqual(linksOf(stranger), [`/?machine=${idA}`, `/?machine=${idB}`], "那台的项目带不到别的机器上，从首页开始");
    assert.ok(!stranger.text.includes("李四"));

    // 只有一台的人不带编号直接打开，页面照样盖着编号。
    assert.equal(metaOf(await get("/", li)), idC);

    // 「我的账号」那页说的是网址指明的那台；没指明、指的不在名下就不盖编号，页面里不会替人挑一台去解绑。
    // 检出里没构建过前端时 Hub 没有自带的那份，这一页是一句说明，没有编号可看。
    const account = await get(on(idB, "/hub"));
    if (!/没有自带前端/.test(account.text)) {
      assert.equal(metaOf(account), idB);
      for (const path of ["/hub", on(idC, "/hub"), "/hub?machine="]) assert.equal(metaOf(await get(path, zhang, last)), null, path);
      assert.equal(metaOf(await get("/hub", li)), idC);
    }
  }

  // ── 两台前端不一样，各发各的 ─────────────────────────────────────────────────────
  {
    const pageA = await get(on(idA, "/"));
    assert.equal(titleOf(pageA), "Navi office-060");
    assert.equal(metaOf(pageA), idA);
    assert.match(pageA.text, /navi-human-action-token" content="tok-a\./, "真人动作凭据也是那一台的");
    assert.match((await get(on(idB, "/"))).text, /navi-human-action-token" content="tok-b\./);

    // 跟着浏览器的走法：从页面里的入口开始，相对地址以来要的那个文件自己的地址为基准，来处也是它。
    const files = (one: typeof office) => `/_hub/web/${one.manifest.webHash}/`;
    for (const [id, one, marker] of [[idA, office, "office-060"], [idB, house, "house-061"]] as const) {
      const page = await get(on(id, "/projects/p/tasks/t"));
      const entry = /<script type="module" src="([^"]+)">/.exec(page.text)![1]!;
      assert.equal(entry, `${files(one)}assets/main.js`, "入口的地址写明是哪一份");
      const main = await get(entry, zhang, { referer: `${hubUrl}${on(id, "/projects/p/tasks/t")}` });
      assert.ok(main.text.includes(marker), main.text);
      const lazyUrl = new URL(/import "([^"]+)"/.exec(main.text)![1]!, `${hubUrl}${entry}`);
      const lazy = await get(lazyUrl.pathname, zhang, { referer: `${hubUrl}${entry}` });
      assert.equal(lazy.status, 200);
      assert.ok(lazy.text.includes(marker), `懒加载的也是这一份的：${lazy.text}`);

      // 产物里写死的 `/assets/…`（老前端的懒加载、样式里的字体）：带身份的文件来要，跳回同一份里。
      const css = `${files(one)}assets/main.css`;
      const font = await get("/assets/font.woff2", zhang, { referer: `${hubUrl}${css}` });
      assert.equal(font.status, 307);
      assert.equal(font.headers["cache-control"], "no-store");
      assert.equal(font.headers.location, `${files(one)}assets/font.woff2`);
      assert.equal((await get(String(font.headers.location))).text, marker);
      // 页面来要、或者直接带着编号：跳到那一台的那份，后面的依赖接着带身份。
      for (const reply of [await get(`/${SHARED_ASSET}`, zhang, { referer: `${hubUrl}/?project=p&machine=${id}` }), await get(on(id, `/${SHARED_ASSET}`))]) {
        assert.equal(reply.status, 307);
        assert.equal(reply.headers.location, `${files(one)}${SHARED_ASSET}`);
      }
    }
    assert.equal((await get(`/${SHARED_ASSET}`)).status, 404, "说不清是谁来要的：不挑一个给");
    assert.equal((await get(`/${SHARED_ASSET}`, zhang, { referer: `${hubUrl}/assets/main.js` })).status, 404, "来要的文件两份里都有，也说不清");
    assert.equal((await get("/assets/only-office.js", zhang, { referer: `${hubUrl}${files(house)}assets/main.js` })).status, 404, "认准的那一份里没有，不拿别的版本的顶");
    assert.equal((await get(`${files(house)}assets/only-office.js`)).status, 404);
  }

  // ── 不认识编号的老前端 ──────────────────────────────────────────────────────────
  {
    localA.setState({ version: "0.5.0", webHash: old.manifest.webHash });
    const upgrade = await until("那台换成老前端后说要升级", 10_000, async () => {
      const page = await get(on(idA, "/"));
      return /要升级/.test(page.text) && page;
    });
    assert.equal(titleOf(upgrade), "「公司 Mac」上的 Navi 要升级");
    assert.match(upgrade.text, /0\.5\.0/);
    assert.deepEqual(linksOf(upgrade), [`/?machine=${idB}`], "另一台照样打得开");
    assert.equal(upgrade.headers["set-cookie"], undefined);
    localC.setState({ version: "0.5.0", webHash: old.manifest.webHash });
    await until("名下只有一台的人，老前端照发", 10_000, async () => titleOf(await get("/", li)) === "Navi old-050");
    localA.setState({ version: "0.6.0", webHash: office.manifest.webHash });
    localC.setState({ version: "0.6.1", webHash: house.manifest.webHash });
    await until("升级后自己打开", 10_000, async () => titleOf(await get(on(idA, "/"))) === "Navi office-060");
  }

  // ── 一台重连、离线，另一台一下都没断 ──────────────────────────────────────────────
  {
    const before = Date.now();
    let ticks = 0;
    const stop = sse(port, on(idB, "/api/events?every=50"), zhang, () => { ticks++; });
    // 同一台机器再拨一条：顶掉它自己那条旧的。
    const twin = start("a2", machineA, office);
    await twin.waitFor((e) => e.ev === "connected", 20_000, "同一台机器的第二条隧道连上");
    await localA.waitFor((e) => e.ev === "disconnected" && e.t > before, 5_000, "旧的那条被顶掉");
    await twin.stop();
    await until("旧的那条自己连回来", 15_000, async () => (await get(on(idA, "/api/health"))).json().local === "a");

    await localA.stop();
    const gone = await until("A 停了：按编号说它不在线", 10_000, async () => {
      const reply = await get(on(idA, "/api/projects"));
      return reply.status === 503 && reply.json();
    });
    assert.equal(gone.hubOffline, true);
    assert.match(gone.error, /「公司 Mac」上的 Navi 不在线/);
    assert.equal((await get("/api/projects")).status, 409, "只剩一台在线也不猜");
    const offline = await get(on(idA, "/?project=p1"));
    assert.equal(offline.status, 503);
    assert.equal(titleOf(offline), "「公司 Mac」上的 Navi 不在线");
    assert.deepEqual(linksOf(offline), [`/?machine=${idB}`]);
    assert.equal((await get("/", zhang, { cookie: `navi_hub_machine=${idA}` })).status, 302, "上次那台不在线也还是跳它，由它的离线页说话");
    assert.match((await get("/")).text, /公司 Mac<\/a><span>上次在线 <time[\s\S]*家里 PC<\/a><span class="on">在线/);
    const list = (await get("/api/hub/machines")).json();
    assert.deepEqual(list.map((m: any) => [m.online, m.version]), [[false, "0.6.0"], [true, "0.6.1"]]);
    assert.ok(Date.parse(list[0].lastSeenAt) >= before - 60_000);
    assert.ok(offline.text.includes(`<a href="/hub?machine=${idA}">我的账号</a>`), "去解绑的入口带着这一台的编号");
    // 不在线的那台，开着的页面还能懒加载它那份资源。
    assert.match((await get(`/_hub/web/${office.manifest.webHash}/${SHARED_ASSET}`)).text, /office-060/);

    assert.equal(dropsSince(localB, before), 0, "B 的隧道没断过");
    const mark = ticks;
    await until("B 上开着的事件流还在走", 3_000, async () => ticks > mark);
    stop();
    localA = start("a", machineA, office);
    await localA.waitFor((e) => e.ev === "connected", 20_000, "A 连回来");
  }

  // ── 停用账号：两台都断，恢复后都连回来 ────────────────────────────────────────────
  {
    const users = (await get("/api/users", zhang)).json();
    const liId = (users.users ?? users).find((u: { name: string }) => u.name === "李四").id;
    // 借机绑第二台给李四：换绑到别的账号，原主当场没了它，李四原来那台不动。
    const moved = Date.now();
    await bind(hub, hub.memberKey, machineA, "公司 Mac");
    assert.equal((await get(on(idA, "/api/health"))).status, 409, "张三这边按编号再也到不了它");
    assert.equal((await get("/api/health")).json().local, "b", "张三只剩一台，不带编号又照常了");
    await localA.waitFor((e) => e.ev === "connected" && e.t > moved && e.account.name === "李四", 15_000, "A 以李四的身份连回来");
    await until("李四按编号到得了 A", 5_000, async () => (await get(on(idA, "/api/health"), li)).json().local === "a");
    assert.equal((await get(on(idC, "/api/health"), li)).json().local, "c");
    assert.equal((await get("/api/health", li)).status, 409, "李四现在有两台了");
    assert.equal(dropsSince(localC, moved) + dropsSince(localB, moved), 0, "别的两台都没断过");

    const at = Date.now();
    assert.equal((await http(port, "POST", `/api/users/${liId}/suspend`, { headers: zhang })).status, 200);
    for (const local of [localA, localC]) {
      await local.waitFor((e) => e.ev === "disconnected" && e.t > at, 5_000, "停用后当场断开");
      await local.waitFor((e) => e.ev === "dial-failed" && e.refused && e.t > at, 5_000, "再拨被拒");
    }
    assert.equal(dropsSince(localB, at), 0, "张三的不受影响");
    assert.equal((await http(port, "POST", `/api/users/${liId}/resume`, { headers: zhang })).status, 200);
    for (const local of [localA, localC]) await local.waitFor((e) => e.ev === "connected" && e.t > at, 15_000, "恢复后连回来");
  }

  // ── 解绑一台不影响另一台：网页上、命令行里 ────────────────────────────────────────
  {
    const users = navi(data, ["hub", "users"]);
    assert.ok(users.out.includes(`${idC}（李四的本）、${idA}（公司 Mac）`), users.out);
    const listed = navi(data, ["hub", "bindings"]);
    for (const [who, id, name] of [["张三", idB, "家里 PC"], ["李四", idC, "李四的本"], ["李四", idA, "公司 Mac"]]) assert.ok(listed.out.includes(`${who}\t${id}\t${name}\t`), listed.out);

    const vague = navi(data, ["hub", "unbind", "李四"]);
    assert.notEqual(vague.status, 0, "名下有两台、没说是哪台：不替人挑");
    assert.ok(vague.out.includes(`navi hub unbind ${idA}\t公司 Mac`) && vague.out.includes(`navi hub unbind ${idC}\t李四的本`), vague.out);
    assert.equal((await get("/api/hub/machines", li)).json().length, 2, "一台都没解");

    const at = Date.now();
    const one = navi(data, ["hub", "unbind", idA]);
    assert.equal(one.status, 0, one.out);
    assert.ok(one.out.includes(`李四 ↔ ${idA}（公司 Mac）`), one.out);
    await localA.waitFor((e) => e.ev === "disconnected" && e.t > at, 10_000, "解掉的那台断开");
    await localA.waitFor((e) => e.ev === "dial-failed" && e.refused && e.t > at, 10_000, "再拨被拒");
    assert.equal((await get(on(idA, "/api/health"), li)).status, 409);
    assert.equal((await get(on(idC, "/api/health"), li)).json().local, "c");
    assert.equal(dropsSince(localC, at), 0, "另一台没断过");

    // 绑回张三名下，再从网页上解：编号没变，旧网址接着能用。
    assert.equal(await bind(hub, hub.adminKey, machineA, "公司 Mac"), printA);
    await until("重新绑定后编号不变", 15_000, async () => (await get(on(idA, "/api/health"))).json().local === "a");
    const again = Date.now();
    assert.equal((await http(port, "DELETE", `/api/hub/bindings/${printB}`, { headers: li })).status, 404, "成员解不了别人的");
    assert.equal((await get("/api/hub/machines")).json().length, 2);
    assert.equal((await http(port, "DELETE", `/api/hub/bindings/${printA}`, { headers: zhang })).status, 200);
    assert.equal((await get(on(idA, "/api/health"))).json().hubMachine, "unknown", "解掉的编号报错，不退回剩下那台");
    assert.equal((await get(on(idB, "/api/health"))).json().local, "b");
    assert.equal(dropsSince(localB, again), 0, "剩下那台没断过");
  }

  console.log("✓ hub-machines：两台各到各的、接口不猜、机器列表、选一台与上次那台、改名、前端各发各的、老前端要升级、重连/离线/停用/换绑/解绑互不影响、命令行指明是哪台");
} finally {
  await hub?.stop();
  cleanup();
}
