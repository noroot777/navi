// Hub 在网页上更新自己（docs/hub.md 10.6）。真的入口脚本 desktop/linux/bin/navi 起真 Hub，外面套一个替 systemd 的循环（退出
// 就再起），发布地址是假的，包是桩：node 和代码借这份检出的，版本号由包自己的 build-manifest.json 说了算。
//   · 查最新版、只有管理员能看能点、重复点、版本对不上；
//   · 更新成功：版本换了、登录和账号都在、旧版本清掉，接着能再更新一次；
//   · 没有签名、签名不对、包里不是这一版、跑不起来：停在原来的版本，原因留得住；
//   · 换过去之后起不来 / 卡住：自动退回，库也退回；旧服务退出前答应过的写入一样不丢，新版本站住之前不放请求进来；
//   · 新版本写库写到一半被杀，留下没收尾的日志：退回之后库是完好的；备份坏了就停着，不拿坏库起旧版本；
//   · 更新记录读不出、写坏了、指着的那一版不见了：不起、不退回 /opt 那一版、不删版本，修好了接着用；
//   · 新版本还在起的时候又有人启动、又有人跑管理命令：都拦下，不算次数、不动库；管理命令正跑着就等它完再备份；
//   · 备份不了、目录写不进、下到一半被重启：停在原来的版本，说得出原因，还能再点；
//   · 之后在 /opt 手动装了别的版本：听手动装的；
//   · 不是从发布包装的、自己构建的、不在 systemd 下：说明为什么不能更新。
//
// 跑法：npm -w server run test:hub-program-update
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, sign } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serverPackageCanonical, type HubProgramView } from "@navi/shared/hub";
import { webBuildManifest } from "@navi/shared/web-build";
import { acquireMaintenanceLocks } from "../src/maintenance-lock.js";
import { ProgramFiles } from "../src/hub/program-files.js";
import { resourceKeysFor } from "../src/resource-claim.js";
import { bearer, cleanup, freePort, http, makeDist, releaseKey, releasePublicKey, scratch, sleep } from "./hub-test-kit.js";

const launcher = fileURLToPath(new URL("../../desktop/linux/bin/navi", import.meta.url));
const cliSource = new URL("../src/cli.ts", import.meta.url).href;
const tsxApi = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm/api")).href;

/** 包里那份 cli.js 起服务时怎么样：照常、一起来就崩、写库写到一半被杀、起来了但一直不听端口。后三种先动一下库，看退不退得回去。 */
type Temper = "good" | "crash" | "torn" | "hang" | "broken";
const spoil = `
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(process.env.NAVI_DB);
  db.exec("CREATE TABLE IF NOT EXISTS from_the_future (id INTEGER)");
  db.close();`;
const onServe: Record<Temper, string> = {
  good: "",
  broken: "",
  crash: `if (process.argv[2] === "serve") {${spoil}\n  console.error("新版本崩了"); process.exit(1); }`,
  // 缓存只留几页，没提交的改动就会先写进主文件，-journal 里是改之前的样子。
  torn: `if (process.argv[2] === "serve") {${spoil}
    const torn = new DatabaseSync(process.env.NAVI_DB);
    torn.exec("PRAGMA cache_size=5; BEGIN IMMEDIATE; UPDATE users SET name = 'x'; CREATE TABLE torn (v TEXT)");
    const put = torn.prepare("INSERT INTO torn VALUES (?)");
    for (let i = 0; i < 100; i += 1) put.run("x".repeat(100_000));
    const { statSync } = await import("node:fs");
    console.error("新版本写到一半被杀，日志 " + (statSync(process.env.NAVI_DB + "-journal").size > 0 ? "留下了" : "是空的"));
    process.kill(process.pid, "SIGKILL"); await new Promise(() => {}); }`,
  hang: `if (process.argv[2] === "serve") {${spoil}\n  console.error("新版本卡住了"); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); await new Promise(() => {}); }`,
};

/** 解开的一版放到 `parent/navi-<版本>`。`claims`：包里写的版本号，缺省就是它。 */
function layOut(parent: string, version: string, temper: Temper = "good", claims = version): string {
  const root = join(parent, `navi-${version}`);
  for (const dir of ["bin", "runtime", "app/server/dist", "app/web"]) mkdirSync(join(root, dir), { recursive: true });
  copyFileSync(launcher, join(root, "bin", "navi"));
  chmodSync(join(root, "bin", "navi"), 0o755);
  if (temper !== "broken") symlinkSync(process.execPath, join(root, "runtime", "node"));
  const dist = makeDist(`program-${claims}`, claims);
  spawnSync("cp", ["-R", dist, join(root, "app", "web", "dist")]);
  writeFileSync(join(root, "app", "web", "build-manifest.json"), JSON.stringify(webBuildManifest(dist, { version: claims, commit: null })));
  writeFileSync(join(root, "app", "package.json"), '{"type":"module"}');
  writeFileSync(join(root, "app", "server", "dist", "cli.js"), `
process.env.NAVI_TEST_WEB_ROOT = ${JSON.stringify(join(root, "app", "web"))}.replace(${JSON.stringify(root)}, new URL("../../..", import.meta.url).pathname.replace(/\\/$/, ""));
if (process.argv[2] === "hub") console.error(${JSON.stringify(`命令用的是 ${claims}`)});
${onServe[temper]}
(await import(${JSON.stringify(tsxApi)})).register();
await import(${JSON.stringify(cliSource)});
`);
  return root;
}

// ── 假的发布地址 ─────────────────────────────────────────────────────────────
const files = new Map<string, Buffer>();
let latest = "1.0.0";
let lookupFails = false;
/** 这些地址只答一个头，之后一直不给数据。 */
const stalled = new Set<string>();
const site = createServer((req, res) => {
  if (req.url === "/releases/latest") {
    if (lookupFails) return void res.writeHead(503).end();
    return void res.writeHead(302, { location: `http://127.0.0.1/releases/tag/v${latest}` }).end();
  }
  const body = files.get(req.url!);
  if (stalled.has(req.url!)) return void res.writeHead(200, { "content-length": 1000 }).write("x");
  if (!body) return void res.writeHead(404).end();
  res.writeHead(200, { "content-length": body.length }).end(body);
});
await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}/releases/download`;

const packages = join(scratch, "packages");
/** 发布一版，`latest` 跟着变成它。 */
function release(version: string, { temper = "good", claims, signing = "ok" }: { temper?: Temper; claims?: string; signing?: "ok" | "none" | "wrong" } = {}): void {
  const name = `navi-${version}-linux-${process.arch}.tar.gz`;
  mkdirSync(packages, { recursive: true });
  layOut(packages, version, temper, claims);
  const packed = spawnSync("tar", ["-czf", join(packages, name), "-C", packages, `navi-${version}`]);
  assert.equal(packed.status, 0, String(packed.stderr));
  const gz = readFileSync(join(packages, name));
  // 签名不对：拿另一版的名字签的，正好是「用旧包顶替新版本」。
  const signedName = signing === "wrong" ? name.replace(version, "1.0.0") : name;
  const signature = sign(null, Buffer.from(serverPackageCanonical(signedName, createHash("sha256").update(gz).digest("hex"))), releaseKey.privateKey).toString("base64");
  files.set(`/releases/download/v${version}/${name}`, gz);
  if (signing !== "none") files.set(`/releases/download/v${version}/${name}.sig`, Buffer.from(`${signature}\n`));
  latest = version;
}

/** 发布地址上的前端包，永远下不完：让 `navi hub fetch-web` 一直跑着。 */
const endlessWeb = "/releases/download/v9.9.9/navi-web-9.9.9.tar.gz";
stalled.add(endlessWeb);

// ── 替 systemd：`/opt/navi` 软链、退出就再起 ──────────────────────────────────────
const opt = join(scratch, "opt");
mkdirSync(opt, { recursive: true });
const data = join(scratch, "data");
const port = await freePort();
const env: Record<string, string> = {
  HOME: scratch, PATH: "/usr/bin:/bin", NAVI_DATA_DIR: data, NAVI_DB: join(data, "navi.db"), NAVI_TEST_NO_MODEL_PROBE: "1", NAVI_HUB_RELEASE_PUBKEY: releasePublicKey,
  PORT: String(port), NAVI_LISTEN_HOST: "127.0.0.1", INVOCATION_ID: "test",
};
const linkTo = (root: string) => { rmSync(join(opt, "navi"), { force: true }); symlinkSync(root, join(opt, "navi")); };
const command = (...args: string[]) => spawnSync(join(opt, "navi", "bin", "navi"), args, { env, encoding: "utf8", timeout: 60_000 });

let log = "";
let service: ChildProcess | null = null;
let enabled = false;
let starts = 0;
function launch(): void {
  starts += 1;
  // 自成一组：入口脚本留的那个看守跟着一起收，等同 systemd 收整个 cgroup。
  const child = spawn(join(opt, "navi", "bin", "navi"), ["serve"], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  service = child;
  child.stdout!.on("data", (d) => { log += d; });
  child.stderr!.on("data", (d) => { log += d; });
  child.on("exit", () => {
    try { process.kill(-child.pid!, "SIGKILL"); } catch { /* 组里没别人了 */ }
    if (enabled) setTimeout(() => { if (enabled) launch(); }, 100);
  });
}
async function systemctlStop(): Promise<void> {
  enabled = false;
  if (service && service.exitCode === null && service.signalCode === null) {
    service.kill("SIGTERM");
    await new Promise((resolve) => service!.once("exit", resolve));
  }
}
const systemctlStart = () => { enabled = true; launch(); };

let key = "";
const view = async (as = key): Promise<HubProgramView> => {
  const reply = await http(port, "GET", "/api/hub/program", { headers: bearer(as) });
  assert.equal(reply.status, 200, reply.text);
  return reply.json();
};
const press = (version: string, as = key) => http(port, "POST", "/api/hub/program/update", { headers: bearer(as), body: { version } });
/** 等到 Hub 答得出、且答的满足条件。重启途中连不上不算错。 */
async function until(what: string, ready: (view: HubProgramView) => boolean, timeoutMs = 60_000): Promise<HubProgramView> {
  const started = Date.now();
  let last: unknown = null;
  for (;;) {
    try {
      const now = await view();
      last = now;
      if (ready(now)) return now;
    } catch (error) { last = (error as Error).message; }
    assert.ok(Date.now() - started < timeoutMs, `没等到${what}，最后是 ${JSON.stringify(last)}\n${log.slice(-6000)}`);
    await sleep(100);
  }
}
const program = (...path: string[]) => join(data, "program", ...path);
/** 点更新，等它停下来（没换成）。 */
async function failsWith(version: string, pattern: RegExp): Promise<void> {
  await until(`查到 ${version}`, (now) => now.latest === version && now.canUpdate);
  assert.equal((await press(version)).status, 202);
  const now = await until(`${version} 停下来`, (one) => !!one.failure && !one.update);
  assert.match(now.failure!.error, pattern);
  assert.equal(now.failure!.version, version);
}
/** 查到的最新版本管 10 分钟：测试里换了一版，重启一次让它重查。 */
async function freshLookup(): Promise<void> { await systemctlStop(); systemctlStart(); await until("重启好", () => true); }

try {
  linkTo(layOut(opt, "1.0.0"));
  const init = command("hub", "init", "--admin", "张三", "--public-url", `http://127.0.0.1:${port}`);
  assert.equal(init.status, 0, init.stdout + init.stderr);
  assert.equal(command("hub", "set", "web-download-base", base).status, 0);
  systemctlStart();
  const claim = /\/claim\/(\S+)/.exec(init.stdout)![1]!;
  for (let i = 0; i < 300 && !/server on/.test(log); i += 1) await sleep(100);
  key = (await http(port, "POST", `/api/auth/claim/${claim}`)).json().key;
  const member = (await http(port, "POST", "/api/users", { headers: bearer(key), body: { name: "李四" } })).json();
  const memberKey = (await http(port, "POST", `/api/auth/claim/${member.inviteUrl.split("/").at(-1)}`)).json().key;

  // ── 已是最新、查不到、只有管理员 ─────────────────────────────────────────────
  assert.deepEqual(await view(), { version: "1.0.0", latest: "1.0.0", checkError: null, blocked: null, canUpdate: false, update: null, failure: null });
  assert.equal((await press("1.0.0")).status, 409, "已经是这一版");
  for (const reply of [await http(port, "GET", "/api/hub/program", { headers: bearer(memberKey) }), await press("1.1.0", memberKey)]) assert.equal(reply.status, 403, reply.text);
  assert.equal((await http(port, "GET", "/api/hub/program")).status, 401);

  // ── 更新成功，再更新一次 ─────────────────────────────────────────────────────
  release("1.1.0");
  await freshLookup();
  assert.equal((await press("1.0.5")).status, 409, "只能更新到查到的最新那一版");
  assert.equal((await view()).canUpdate, true);
  const [one, two] = await Promise.all([press("1.1.0"), press("1.1.0")]);
  assert.deepEqual([one.status, two.status].sort(), [202, 409], "同时点两下只开一次工");
  assert.equal((one.status === 202 ? one : two).json().update.version, "1.1.0");
  await until("换到 1.1.0", (now) => now.version === "1.1.0");
  assert.equal(readFileSync(program("current"), "utf8"), `${realpathSync(join(opt, "navi"))}\n1.1.0\n`);
  for (const left of ["trial", "rollback", "staging", "failed"]) assert.ok(!existsSync(program(left)), `${left} 在放请求进来之前就收掉了`);
  assert.equal((await http(port, "GET", "/api/users", { headers: bearer(key) })).json().length, 2, "账号都在");
  assert.match(command("hub", "list-web").stderr, /命令用的是 1\.1\.0/, "管理命令也跟着用新版本");

  release("1.2.0");
  await freshLookup();
  assert.equal((await press("1.2.0")).status, 202);
  await until("换到 1.2.0", (now) => now.version === "1.2.0");
  assert.deepEqual(readdirSync(program("versions")), ["1.2.0"], "旧版本清掉");

  // ── 没装成的：停在原来的版本，服务没重启过，原因重启后还在 ───────────────────────────────
  for (const [version, options, pattern] of [
    ["1.3.1", { signing: "none" }, /\.sig 失败：HTTP 404/],
    ["1.3.2", { signing: "wrong" }, /发布签名验不过/],
    ["1.3.3", { claims: "1.2.9" }, /包里写的版本是 1\.2\.9，不是 1\.3\.3/],
    ["1.3.4", { temper: "broken" }, /跑不起来/],
  ] as const) {
    release(version, options);
    await freshLookup();
    const before = starts;
    await failsWith(version, pattern);
    assert.equal(starts, before, `${version}：没重启`);
    assert.ok(!existsSync(program("staging")), `${version}：下到一半的收掉`);
    assert.equal((await view()).version, "1.2.0");
  }
  lookupFails = true;
  await freshLookup();
  // 发布地址答不出时会去问 GitHub，那边答不答得出看测试机的网络。
  const offline = await view();
  assert.equal(offline.failure!.version, "1.3.4", "原因重启后还在");
  assert.ok(offline.checkError || offline.latest !== "1.3.4");
  lookupFails = false;

  // ── 换过去之后起不来 / 卡住：退回 1.2.0，库也退回 ───────────────────────────────────
  const tables = () => {
    const db = new DatabaseSync(env.NAVI_DB!, { readOnly: true });
    try { return db.prepare("SELECT name FROM sqlite_master WHERE name = 'from_the_future'").all().length; } finally { db.close(); }
  };
  const integrity = () => {
    const db = new DatabaseSync(env.NAVI_DB!, { readOnly: true });
    try { return Object.values(db.prepare("PRAGMA integrity_check").get()!)[0]; } finally { db.close(); }
  };
  let users = 2;
  /** 新版本卡在半路时来捣乱：再启动两次、跑管理命令。都不许动次数和库。 */
  const meddle = async (version: string) => {
    for (let i = 0; !log.includes("新版本卡住了"); i += 1) { assert.ok(i < 300, log.slice(-4000)); await sleep(100); }
    const trial = readFileSync(program("trial"), "utf8");
    assert.match(trial, new RegExp(`^${version} 1 ${service!.pid} `));
    const again = () => new Promise<number | null>((resolve) => spawn(join(opt, "navi", "bin", "navi"), ["serve"], { env, stdio: "ignore" }).on("exit", resolve));
    assert.deepEqual(await Promise.all([again(), again()]), [1, 1], "上一次启动还没有结果，再启动的不许起");
    assert.equal(readFileSync(program("trial"), "utf8"), trial, "不算次数");
    assert.equal(tables(), 1, "没有趁它还活着换掉库");
    const refused = command("hub", "users");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /正在更新/);
    env.NAVI_PROGRAM_TRIAL_SECONDS = "1";
    service!.kill("SIGKILL");
  };
  for (const [version, temper] of [["1.3.9", "torn"], ["1.4.0", "crash"], ["1.4.1", "hang"]] as const) {
    release(version, { temper });
    await freshLookup();
    if (temper === "hang") env.NAVI_PROGRAM_TRIAL_SECONDS = "600";
    assert.equal((await until(`查到 ${version}`, (one) => one.canUpdate)).latest, version);
    assert.equal((await press(version)).status, 202);
    await until("就要重启", (one) => one.update?.phase === "restarting");
    // 已经定了要换、旧服务还没退出：这时答应的写入，退回之后还得在。
    const late = await http(port, "POST", "/api/users", { headers: bearer(key), body: { name: `王五${version}` } });
    assert.equal(late.status, 201, late.text);
    users += 1;
    if (temper === "hang") await meddle(version);
    const back = await until(`${version} 退回`, (one) => !!one.failure && !one.update);
    assert.match(back.failure!.error, /没能起来，已经退回原来的版本和更新前的数据/);
    assert.equal(back.failure!.version, version);
    delete env.NAVI_PROGRAM_TRIAL_SECONDS;
    assert.match(log, { torn: /新版本写到一半被杀，日志 留下了/, crash: /新版本崩了/, hang: /新版本卡住了/ }[temper]);
    const now = await view();
    assert.equal(now.version, "1.2.0");
    assert.equal(now.canUpdate, true, "还能再试");
    assert.equal(tables(), 0, "新版本动过的库换回来了");
    assert.equal(integrity(), "ok", "换回来的库是完好的");
    assert.deepEqual(readdirSync(program("versions")), ["1.2.0"]);
    assert.equal((await http(port, "GET", "/api/users", { headers: bearer(key) })).json().length, users, "旧服务最后答应的那次也在");
  }

  // ── 换过去之前备份不了：不换 ─────────────────────────────────────────────────────
  release("1.4.2");
  await freshLookup();
  assert.equal((await press("1.4.2")).status, 202);
  await until("就要重启", (one) => one.update?.phase === "restarting");
  chmodSync(program("rollback"), 0o500);
  const noCopy = await until("1.4.2 没换", (one) => !!one.failure && !one.update);
  assert.match(noCopy.failure!.error, /没有换到 1\.4\.2：备份不了数据/);
  assert.equal(noCopy.version, "1.2.0");
  chmodSync(program("rollback"), 0o700);

  // ── 目录写不进：说得出原因，修好了马上能再点 ─────────────────────────────────────────
  release("1.4.3");
  await freshLookup();
  await until("查到 1.4.3", (now) => now.canUpdate);
  chmodSync(program(), 0o500);
  assert.equal((await press("1.4.3")).status, 202);
  assert.match((await until("写不进", (now) => !!now.failure && !now.update)).failure!.error, /更新中断：EACCES/);
  chmodSync(program(), 0o700);

  // ── 下到一半 Hub 被重启：起来后说得出 ───────────────────────────────────────────────
  const slow = `/releases/download/v1.4.3/navi-1.4.3-linux-${process.arch}.tar.gz`;
  stalled.add(slow);
  assert.equal((await press("1.4.3")).status, 202, "上次写不进之后没卡在「正在更新」");
  await until("开始下载", (now) => !!now.update?.received);
  await freshLookup();
  const cut = await view();
  assert.match(cut.failure!.error, /中途重启/);
  assert.equal(cut.version, "1.2.0");
  assert.equal(cut.canUpdate, true);
  stalled.delete(slow);

  // ── 失败过之后更新成了：原因收掉 ────────────────────────────────────────────────
  release("1.5.0");
  await freshLookup();
  await until("查到 1.5.0", (now) => now.latest === "1.5.0");
  // 顺带：一条管理命令正跑着，备份等它完。
  const busy = spawn(join(opt, "navi", "bin", "navi"), ["hub", "fetch-web", "9.9.9"], { env, stdio: "ignore" });
  const ended = new Promise((resolve) => busy.once("exit", resolve));
  const online = () => readdirSync(data).some((name) => name.includes(`.navi-online.${busy.pid}.`));
  for (let i = 0; !online(); i += 1) { assert.ok(i < 100, "管理命令没有在库上登记"); await sleep(100); }
  assert.equal((await press("1.5.0")).status, 202);
  await until("就要重启", (one) => one.update?.phase === "restarting");
  await sleep(6_000);
  assert.match(readFileSync(program("trial"), "utf8"), /^1\.5\.0 0 /, "管理命令还在写库，没有开始试");
  assert.ok(!existsSync(program("rollback", "db")), "也没有备份");
  busy.kill("SIGTERM");
  await ended;
  assert.equal((await until("换到 1.5.0", (now) => now.version === "1.5.0")).failure, null);

  // ── 更新记录读不出、写坏了：不起、什么都不动，修好了接着用 ────────────────────────────────
  await systemctlStop();
  const current = readFileSync(program("current"), "utf8");
  const refuses = (what: string, pattern: RegExp, commands = [["serve"], ["hub", "users"]]) => {
    for (const args of commands) {
      const reply = command(...args);
      assert.equal(reply.status, 1, `${what}：navi ${args.join(" ")} 不许往下走\n${reply.stdout}${reply.stderr}`);
      assert.match(reply.stderr, pattern, what);
      assert.doesNotMatch(reply.stdout + reply.stderr, /server on/, what);
    }
  };
  /** 弄坏、看它拒绝、再修好。 */
  const locked = (path: string, pattern: RegExp) => {
    chmodSync(path, 0o000);
    refuses(`${path} 读不出`, pattern);
    chmodSync(path, 0o700);
  };
  locked(data, /进不去/);
  locked(program(), /读不进去/);
  locked(program("current"), /current 读不出来/);
  for (const bad of ["", "只有一行\n", current.replace("1.5.0", "../x"), `${current}多一行\n`]) {
    writeFileSync(program("current"), bad);
    refuses(`current 是 ${JSON.stringify(bad)}`, /current 写的不对/);
    assert.throws(() => new ProgramFiles(program()).tidy(realpathSync(join(opt, "navi"))), /写的不对/);
  }
  writeFileSync(program("current"), current);
  renameSync(program("versions", "1.5.0"), program("away"));
  refuses("那一版不见了", /1\.5\.0 用不了/);
  renameSync(program("away"), program("versions", "1.5.0"));

  writeFileSync(program("trial"), "1.5.0 0 0 0\n");
  chmodSync(program("trial"), 0o000);
  refuses("trial 读不出", /trial 读不出来/, [["serve"]]);
  chmodSync(program("trial"), 0o600);
  writeFileSync(program("trial"), "1.5.0 两次\n");
  refuses("trial 写坏了", /trial 写的不对/, [["serve"]]);
  assert.ok(!existsSync(program("rollback")), "没有备份、没有退回");
  // 该退回了，备份却是坏的：现在这份库不动，记录都留着。
  writeFileSync(program("trial"), "1.5.0 2 0 0\n");
  mkdirSync(program("rollback"));
  writeFileSync(program("rollback", "db"), "不是库".repeat(1000));
  const untouched = readFileSync(env.NAVI_DB!);
  refuses("备份坏了", /更新前的数据备份 .* 是坏的/, [["serve"]]);
  assert.ok(readFileSync(env.NAVI_DB!).equals(untouched));
  assert.equal(readFileSync(program("trial"), "utf8"), "1.5.0 2 0 0\n");
  assert.equal(readFileSync(program("current"), "utf8"), current);
  rmSync(program("rollback"), { recursive: true });
  rmSync(program("trial"));

  const lock = acquireMaintenanceLocks(resourceKeysFor(env.NAVI_DB!, join(data, "runs")), "测试里的维护");
  refuses("别的维护命令正握着库", /另一个维护命令正在用这份数据.*测试里的维护/, [["hub", "users"]]);
  lock.release();

  assert.deepEqual(readdirSync(program("versions")), ["1.5.0"], "一个版本都没删");
  systemctlStart();
  assert.equal((await until("修好之后照常起来", () => true)).version, "1.5.0");
  assert.equal((await http(port, "GET", "/api/users", { headers: bearer(key) })).json().length, users);

  // ── 手动装的优先，网页装的那份收掉 ───────────────────────────────────────────────
  await systemctlStop();
  linkTo(layOut(opt, "1.6.0"));
  systemctlStart();
  await until("手动装的 1.6.0", (now) => now.version === "1.6.0");
  assert.deepEqual(readdirSync(program("versions")), []);

  // ── 不支持的几种 ────────────────────────────────────────────────────────────
  await systemctlStop();
  delete env.INVOCATION_ID;
  systemctlStart();
  assert.match((await until("起来", () => true)).blocked!, /systemd/);
  assert.equal((await press("1.7.0")).status, 409);
  await systemctlStop();
  env.INVOCATION_ID = "test";
  linkTo(layOut(opt, "dev+abc1234"));
  systemctlStart();
  const dev = await until("自己构建的", (now) => now.version === "dev+abc1234");
  assert.match(dev.blocked!, /自己构建/);
  assert.equal(dev.canUpdate, false);

  console.log("test-hub-program-update: ok");
} finally {
  await systemctlStop();
  site.close();
  cleanup();
}
