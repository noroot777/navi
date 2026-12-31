// test:hub-push-relay 用的几件事：中转前面的 TLS（线上是 nginx；记下经过的每一段，可以装作断网、丢掉答复）、照手机的做法去中转
// 登记、拿一份机器身份直接跟中转说话（冒充别的 Hub、伪造、重放）。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, randomBytes, randomUUID, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  RELAY_CONFIRM_PATH, RELAY_HUB_PATH, RELAY_PHONES_PATH, RELAY_REVOKE_PATH, relayHubCanonical,
  type RelayGrant, type RelayHubCall, type RelayHubRequest,
} from "@navi/shared/push-relay";
import { http, scratch, type Machine, type Reply } from "./hub-test-kit.js";
import { until, type FakeApns } from "./hub-push-kit.js";

export const RELAY_MAIN = "relay.localhost";
export const RELAY_HOST = `push.${RELAY_MAIN}`;

/** 一张只活这一次的 CA，和它给中转域名签的证书。`ca` 是文件，交给 Hub 的 NODE_EXTRA_CA_CERTS。 */
export function relayPki(): { ca: string; key: Buffer; cert: Buffer } {
  const dir = join(scratch, "relay-pki");
  mkdirSync(dir, { recursive: true });
  // Windows 不自带 openssl，用 Git for Windows 里的那份
  const gitOpenssl = join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin", "openssl.exe");
  const ssl = (...args: string[]) => execFileSync(process.platform === "win32" && existsSync(gitOpenssl) ? gitOpenssl : "openssl", args, { cwd: dir, stdio: "pipe" });
  ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=Navi Test Relay CA",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign");
  ssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", `/CN=${RELAY_HOST}`);
  writeFileSync(join(dir, "leaf.ext"), `subjectAltName=DNS:${RELAY_HOST},DNS:${RELAY_MAIN}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  ssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "2", "-extfile", "leaf.ext");
  return { ca: join(dir, "ca.pem"), key: readFileSync(join(dir, "leaf.key")), cert: readFileSync(join(dir, "leaf.pem")) };
}

/** 中转前面的那一层 TLS，Host 原样带过去。pass 照转；down 掐断；lost 转过去、但不把答复带回来。 */
export class RelayFront {
  mode: "pass" | "down" | "lost" = "pass";
  /** 经过的正文。 */
  readonly bodies: string[] = [];
  url = "";
  private server: https.Server | null = null;

  async start(tls: { key: Buffer; cert: Buffer }, target: number): Promise<string> {
    const server = https.createServer(tls, (req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => void (async () => {
        if (this.mode === "down") return void req.socket.destroy();
        this.bodies.push(raw);
        const reply = await http(target, req.method!, req.url!, { body: raw, headers: { "content-type": "application/json", host: String(req.headers.host), "x-forwarded-for": "203.0.113.7" } }).catch(() => null);
        if (!reply || this.mode === "lost") return void req.socket.destroy();
        res.writeHead(reply.status, { "content-type": String(reply.headers["content-type"]) }).end(reply.body);
      })());
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    this.url = `https://${RELAY_HOST}:${(server.address() as AddressInfo).port}`;
    return this.url;
  }

  stop(): void {
    this.server?.closeAllConnections();
    this.server?.close();
  }
}

/** 直接跟中转那台 Hub 说话，不经 TLS 那一层。`from`：从哪个地址来的。 */
export class RelayClient {
  constructor(private readonly port: number, private readonly apns: FakeApns) {}

  call(method: string, path: string, body?: unknown, { host = RELAY_HOST, from = "198.51.100.1" } = {}): Promise<Reply> {
    return http(this.port, method, path, { body, headers: { host, "x-forwarded-for": from } });
  }

  register(token: string, hub: string, patch: Record<string, unknown> = {}, from?: string): Promise<Reply> {
    return this.call("POST", RELAY_PHONES_PATH, { token, environment: "production", topic: "dev.navi.mobile", hub, ...patch }, { from });
  }

  /** 手机上那一整套：登记、等验证码的通知、报回去。 */
  async grant(token: string, hub: string, from?: string): Promise<RelayGrant> {
    const asked = await this.register(token, hub, {}, from);
    assert.equal(asked.status, 200, asked.text);
    const { challenge } = asked.json();
    const pushed = await until(() => this.apns.got.find((one) => one.body.relay?.challenge === challenge), "验证码的通知");
    assert.equal(pushed.token, token);
    const confirmed = await this.call("POST", RELAY_CONFIRM_PATH, { challenge, code: pushed.body.relay.code });
    assert.equal(confirmed.status, 200, confirmed.text);
    return confirmed.json();
  }

  revoke(grant: RelayGrant): Promise<Reply> {
    return this.call("POST", RELAY_REVOKE_PATH, grant);
  }

  hub(request: RelayHubRequest): Promise<Reply> {
    return this.call("POST", RELAY_HUB_PATH, request);
  }
}

const printOf = (publicKey: string): string => createHash("sha256").update(Buffer.from(publicKey, "base64")).digest("hex");

/** 这台机器签好的一封。 */
export function signed(machine: Machine, call: RelayHubCall | object, { relayHost = RELAY_HOST, ts = Date.now() } = {}): RelayHubRequest {
  const payload = JSON.stringify(call);
  const nonce = randomBytes(16).toString("hex");
  const canonical = relayHubCanonical({ relayHost, ts, nonce, fingerprint: printOf(machine.publicKey), payloadHash: createHash("sha256").update(payload).digest("hex") });
  return { publicKey: machine.publicKey, ts, nonce, payload, signature: sign(null, Buffer.from(canonical), createPrivateKey(machine.privateKeyPem)).toString("base64") };
}

export const send = (grant: string, patch: Record<string, unknown> = {}): RelayHubCall =>
  ({ op: "send", grant, id: randomUUID(), collapseId: randomUUID(), expiresAt: Date.now() + 60_000, sealed: Buffer.from("封好的").toString("base64"), ...patch }) as RelayHubCall;
