// test:hub-tunnel、test:hub-machines、test:hub-web-pages 等端到端用例共用的几件事：起一台真 Hub（`navi hub init` + `navi serve`，临时数据根、
// 随机端口）、建账号、绑本机、起假本机（hub-test-local.ts）、发请求、做前端产物夹具。
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Agent, request } from "node:http";
import { createRequire } from "node:module";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HUB_MACHINE_AWARE_META, hubBindCanonical, webManifestCanonical } from "@navi/shared/hub";
import { webBuildManifest } from "@navi/shared/web-build";
import type { WebBuildManifest } from "@navi/shared/web-identity";
import { packWebBundle } from "../src/hub/web-bundle.js";

const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href;
const serverRoot = fileURLToPath(new URL("..", import.meta.url));
const localScript = fileURLToPath(new URL("./hub-test-local.ts", import.meta.url));

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const freePort = () => new Promise<number>((resolve) => {
  const probe = createNetServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});

/** 发布签名用的测试密钥：Hub 经 NAVI_HUB_RELEASE_PUBKEY 认它。 */
export const releaseKey = generateKeyPairSync("ed25519");
export const releasePublicKey = releaseKey.publicKey.export({ type: "spki", format: "der" }).toString("base64");

const running = new Set<ChildProcess>();
export const scratch = mkdtempSync(join(tmpdir(), "navi-hub-e2e-"));
const home = join(scratch, "home");
mkdirSync(home, { recursive: true });

export function cleanup(): void {
  for (const child of running) child.kill("SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
}

const envFor = (data: string, extra: Record<string, string> = {}) => ({
  HOME: home, PATH: "/usr/bin:/bin", NAVI_DATA_DIR: data, NAVI_DB: join(data, "navi.db"), NAVI_TEST_NO_MODEL_PROBE: "1",
  NAVI_HUB_RELEASE_PUBKEY: releasePublicKey, ...extra,
});

export function navi(data: string, args: string[], extra: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, ["--import", tsx, "src/cli.ts", ...args], { cwd: serverRoot, encoding: "utf8", timeout: 120_000, env: envFor(data, extra) });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

/** 同上，但不堵事件循环：命令要连本进程里起的服务（假发布地址）时用它。 */
export function naviAsync(data: string, args: string[], extra: Record<string, string> = {}): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", tsx, "src/cli.ts", ...args], { cwd: serverRoot, env: envFor(data, extra), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout!.on("data", (d) => { out += d; });
    child.stderr!.on("data", (d) => { out += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.on("exit", (status) => { clearTimeout(timer); resolve({ status, out }); });
  });
}

const direct = new Agent({ keepAlive: true, maxSockets: 256 });

export type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: Buffer; text: string; json: () => any };

export function http(port: number, method: string, path: string, options: { headers?: Record<string, string>; body?: unknown; timeoutMs?: number } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const raw = options.body;
    const body = raw === undefined ? undefined : Buffer.isBuffer(raw) ? raw : Buffer.from(typeof raw === "string" ? raw : JSON.stringify(raw));
    const headers = { ...(raw !== undefined && !Buffer.isBuffer(raw) && typeof raw !== "string" ? { "content-type": "application/json" } : {}), ...options.headers };
    const req = request({ agent: direct, host: "127.0.0.1", port, method, path, headers, timeout: options.timeoutMs ?? 30_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode!, headers: res.headers, body: buf, text: buf.toString("utf8"), json: () => JSON.parse(buf.toString("utf8")) });
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error(`${method} ${path} 超时`)));
    req.on("error", reject);
    req.end(body);
  });
}

/** 读一条 SSE，每收到一条 data 回调一次。返回 abort 函数。 */
export function sse(port: number, path: string, headers: Record<string, string>, onData: (data: any) => void): () => void {
  const req = request({ agent: false, host: "127.0.0.1", port, method: "GET", path, headers }, (res) => {
    let buf = "";
    res.on("data", (chunk) => {
      buf += chunk;
      let at: number;
      while ((at = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, at);
        buf = buf.slice(at + 2);
        const line = block.split("\n").find((l) => l.startsWith("data: "));
        if (line) onData(JSON.parse(line.slice(6)));
      }
    });
    res.on("error", () => {});
  });
  req.on("error", () => {});
  req.end();
  return () => req.destroy();
}

export type Hub = {
  port: number; data: string; url: string; log: () => string; stop: () => Promise<void>; adminKey: string; memberKey: string;
  /** 停掉后在同一个端口、同一份数据上再起一次（Hub 重启）。 */
  restart: () => Promise<void>;
};

/** `navi serve` 起 Hub，等到它在监听。 */
async function serveHub(label: string, data: string, port: number, output: string[], extra: Record<string, string>): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--import", tsx, "src/cli.ts", "serve"], {
    cwd: serverRoot, env: { ...envFor(data, extra), PORT: String(port), NAVI_LISTEN_HOST: "127.0.0.1" }, stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(child);
  const mine: string[] = [];
  const take = (d: unknown) => { mine.push(String(d)); output.push(String(d)); };
  child.stdout!.on("data", take);
  child.stderr!.on("data", take);
  const started = Date.now();
  while (!/server on/.test(mine.join(""))) {
    assert.ok(child.exitCode === null, `[${label}] Hub 没起来：\n${output.join("")}`);
    assert.ok(Date.now() - started < 60_000, `[${label}] 等 Hub 超时：\n${output.join("")}`);
    await sleep(100);
  }
  return child;
}

/**
 * 真 Hub：init → serve → 管理员「张三」和成员「李四」各领一把密钥。`publicUrl`：Hub 自己配置的公网地址，缺省是它监听的
 * `http://127.0.0.1:<端口>`；测代理时要一个不是本机地址的（本机地址一律直连、不走代理），由测试里的代理接到这个端口上。
 * `env`：另加的环境变量，每次起（含 restart）现读。
 */
export async function startHub(label: string, { publicUrl, env = {} }: { publicUrl?: string; env?: Record<string, string> } = {}): Promise<Hub> {
  const data = join(scratch, label);
  const port = await freePort();
  const url = publicUrl ?? `http://127.0.0.1:${port}`;
  const init = navi(data, ["hub", "init", "--admin", "张三", "--public-url", url]);
  assert.equal(init.status, 0, init.out);
  const claim = /\/claim\/(\S+)/.exec(init.out)![1]!;
  const output: string[] = [];
  let child = await serveHub(label, data, port, output, env);
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
    }
    running.delete(child);
  };
  const adminKey = (await http(port, "POST", `/api/auth/claim/${claim}`)).json().key;
  const created = await http(port, "POST", "/api/users", { headers: { authorization: `Bearer ${adminKey}` }, body: { name: "李四" } });
  assert.equal(created.status, 201, created.text);
  const memberKey = (await http(port, "POST", `/api/auth/claim/${created.json().inviteUrl.split("/").at(-1)}`)).json().key;
  return {
    port, data, url, adminKey, memberKey, stop,
    log: () => output.join(""),
    restart: async () => {
      await stop();
      child = await serveHub(label, data, port, output, env);
    },
  };
}

export const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

export type Machine = { keyFile: string; publicKey: string; privateKeyPem: string };

export function newMachine(label: string): Machine {
  const { privateKey } = generateKeyPairSync("ed25519");
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const keyFile = join(scratch, `${label}.pem`);
  writeFileSync(keyFile, privateKeyPem, { mode: 0o600 });
  const publicKey = createPublicKey(createPrivateKey(privateKeyPem)).export({ type: "spki", format: "der" }).toString("base64");
  return { keyFile, publicKey, privateKeyPem };
}

/** 这个账号拿一个绑定码，这台机器签名交上去。回机器指纹。 */
export async function bind(hub: Hub, key: string, machine: Machine, machineName = "test"): Promise<string> {
  const { code } = (await http(hub.port, "POST", "/api/hub/bind-code", { headers: bearer(key) })).json();
  return redeem(hub, code, machine, machineName);
}

/** 这台机器拿现成的绑定码签名交上去。回机器指纹。 */
export async function redeem(hub: Hub, code: string, machine: Machine, machineName = "test"): Promise<string> {
  const ts = Date.now();
  const nonce = randomBytes(16).toString("hex");
  const signature = sign(null, Buffer.from(hubBindCanonical({ hubHost: new URL(hub.url).host, ts, nonce, code })), createPrivateKey(machine.privateKeyPem)).toString("base64");
  const bound = await http(hub.port, "POST", "/_hub/bind", { body: { code, publicKey: machine.publicKey, ts, nonce, signature, machineName } });
  assert.equal(bound.status, 200, bound.text);
  return bound.json().fingerprint;
}

export type Local = {
  events: any[];
  setState(next: { version: string; webHash: string; token?: string }): void;
  waitFor(predicate: (event: any) => boolean, timeoutMs?: number, label?: string): Promise<any>;
  pause(): void;
  resume(): void;
  stop(): Promise<void>;
};

export function startLocal(input: { hubUrl: string; signHost?: string; machine: Machine; name: string; version: string; webHash: string; transport?: "upgrade" | "ws" | "auto" }): Local {
  const stateFile = join(scratch, `${input.name}-state.json`);
  const setState = (next: { version: string; webHash: string; token?: string }) => writeFileSync(stateFile, JSON.stringify(next));
  setState({ version: input.version, webHash: input.webHash });
  const child = spawn(process.execPath, ["--import", tsx, localScript], {
    cwd: serverRoot,
    env: { ...process.env, HUB_URL: input.hubUrl, LOCAL_KEY_FILE: input.machine.keyFile, LOCAL_STATE: stateFile, LOCAL_NAME: input.name, LOCAL_SIGN_HOST: input.signHost ?? "", TRANSPORT: input.transport ?? "auto", NODE_USE_ENV_PROXY: "" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  running.add(child);
  const events: any[] = [];
  let buf = "";
  child.stdout!.on("data", (d) => {
    buf += d;
    let at: number;
    while ((at = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, at);
      buf = buf.slice(at + 1);
      try { events.push(JSON.parse(line)); } catch { /* 不是事件 */ }
    }
  });
  return {
    events,
    setState,
    async waitFor(predicate, timeoutMs = 15_000, label = "事件") {
      const started = Date.now();
      for (;;) {
        const hit = events.find(predicate);
        if (hit) return hit;
        assert.ok(Date.now() - started < timeoutMs, `[${input.name}] ${timeoutMs}ms 内没等到${label}：${JSON.stringify(events.slice(-5))}`);
        await sleep(50);
      }
    },
    pause: () => child.kill("SIGSTOP"),
    resume: () => child.kill("SIGCONT"),
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform !== "win32") child.kill("SIGCONT"); // 停着（pause）的收不到 SIGTERM；Windows 没有这个信号
        child.kill("SIGTERM");
        await new Promise((resolve) => child.once("exit", resolve));
      }
      running.delete(child);
    },
  };
}

/**
 * 一份假的 web/dist：index.html 带一段内联脚本（CSP 要给它的 hash），引一个 assets 下的脚本。`machineAware` 为 false：
 * 还不会给请求带机器编号的老前端（docs/hub.md 6.7）。
 */
export function makeDist(name: string, marker: string, asset = `assets/index-${marker.replace(/\W/g, "")}.js`, machineAware = true, extra: Record<string, string> = {}): string {
  const dir = join(scratch, "dists", name);
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, ...asset.split("/")), `console.log(${JSON.stringify(marker)})\n`);
  writeFileSync(join(dir, "favicon.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
  writeFileSync(join(dir, "index.html"), `<!doctype html><html><head><title>Navi ${marker}</title>${machineAware ? `<meta name="${HUB_MACHINE_AWARE_META}" content="1">` : ""}<script>window.BOOT=${JSON.stringify(marker)}</script>` +
    `<script type="module" src="/${asset}"></script></head><body></body></html>\n`);
  for (const [file, content] of Object.entries(extra)) writeFileSync(join(dir, ...file.split("/")), content);
  return dir;
}

export type Fixture = { dist: string; manifest: WebBuildManifest; signed: Buffer; unsigned: Buffer };

export function fixture(name: string, version: string, marker = version, asset?: string, machineAware = true, extra: Record<string, string> = {}): Fixture {
  const dist = makeDist(name, marker, asset, machineAware, extra);
  const manifest = webBuildManifest(dist, { version, commit: null });
  const signature = sign(null, Buffer.from(webManifestCanonical(JSON.stringify(manifest))), releaseKey.privateKey).toString("base64");
  return { dist, manifest, signed: packWebBundle({ dist, manifest, signature }), unsigned: packWebBundle({ dist, manifest }) };
}

export function writeBundle(name: string, gz: Buffer): string {
  const file = join(scratch, `${name}.tar.gz`);
  writeFileSync(file, gz);
  return file;
}
