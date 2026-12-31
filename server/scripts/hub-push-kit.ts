// test:hub-push 用的几件事：假 APNs（HTTP/2 明文，生产、开发各一个端口）、夹在本机和 Hub 之间的一层（记下交来的通知，
// 可以装作断网、丢掉答复、装成没有这个地址的老 Hub）、不起整台本机就能交一条带签名通知的假电脑。
import assert from "node:assert/strict";
import { createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes, randomUUID, sign, verify, type KeyObject } from "node:crypto";
import http from "node:http";
import http2 from "node:http2";
import net, { type AddressInfo } from "node:net";
import { hubNotifyCanonical, type HubNotice, type HubNotifyRequest } from "@navi/shared/hub-push";
import { http as call, sleep, type Hub, type Machine, type Reply } from "./hub-test-kit.js";

export const KEY_ID = "ABCDE12345";
export const TEAM_ID = "TEAM678901";
const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
export const p8 = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
/** 私钥正文里挑一段：日志、接口里都不该出现。 */
export const p8Secret = p8.split("\n")[1]!.slice(10, 50);

export async function until<T>(check: () => T | Promise<T>, label: string, timeoutMs = 20_000): Promise<NonNullable<T>> {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    assert.ok(Date.now() - started < timeoutMs, `${timeoutMs}ms 内没等到：${label}`);
    await sleep(50);
  }
}

/** 一部手机的公钥（base64）和解开封给它的东西的办法。 */
export type Phone = { sealKey: string; open: (sealed: string) => any };

/** RFC 9180 的收件一侧，照手机上那一份（ios/Shared/Seal.swift）的参数；和发件那一侧（hub/push/seal.ts）各写各的。 */
export function newPhone(): Phone {
  const pair = generateKeyPairSync("x25519");
  const raw = (key: KeyObject) => key.export({ type: "spki", format: "der" }).subarray(-32);
  const mine = raw(pair.publicKey);
  const mac = (key: Buffer, ...parts: (Buffer | string)[]) => parts.reduce((hmac, part) => hmac.update(part), createHmac("sha256", key)).digest();
  const none = Buffer.alloc(0);
  const extract = (suite: Buffer, salt: Buffer, label: string, ikm: Buffer) => mac(salt, "HPKE-v1", suite, label, ikm);
  const expand = (suite: Buffer, prk: Buffer, label: string, info: Buffer, length: number) => mac(prk, Buffer.from([0, length]), "HPKE-v1", suite, label, info, Buffer.from([1])).subarray(0, length);
  const [kem, hpke] = [Buffer.from("4b454d0020", "hex"), Buffer.from("48504b45002000010003", "hex")];
  return {
    sealKey: mine.toString("base64"),
    open(sealed) {
      const bytes = Buffer.from(sealed, "base64");
      const [enc, ct, tag] = [bytes.subarray(0, 32), bytes.subarray(32, -16), bytes.subarray(-16)];
      const theirs = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), enc]), format: "der", type: "spki" });
      const secret = expand(kem, extract(kem, none, "eae_prk", diffieHellman({ privateKey: pair.privateKey, publicKey: theirs })), "shared_secret", Buffer.concat([enc, mine]), 32);
      const context = Buffer.concat([Buffer.from([0]), extract(hpke, none, "psk_id_hash", none), extract(hpke, none, "info_hash", Buffer.from("navi-push-v1"))]);
      const prk = extract(hpke, secret, "secret", none);
      const cipher = createDecipheriv("chacha20-poly1305", expand(hpke, prk, "key", context, 32), expand(hpke, prk, "base_nonce", context, 12), { authTagLength: 16 });
      cipher.setAuthTag(tag);
      return JSON.parse(Buffer.concat([cipher.update(ct), cipher.final()]).toString("utf8"));
    },
  };
}

/** 这套测试里的手机都用这一把：谁收到了看令牌。 */
export const phone = newPhone();

/** `shown`：封着的内容解开以后，或者没封的那几个字。 */
export type Pushed = { environment: "production" | "development"; token: string; headers: Record<string, string>; body: any; shown: any; bytes: number; status: number; jwt: string };
type Answer = { status: number; reason?: string; timestamp?: number };

/** 按设备令牌定怎么答；没定的答 200。每条都验 JWT。 */
export class FakeApns {
  readonly got: Pushed[] = [];
  readonly answers = new Map<string, Answer>();
  /** 所有请求一律这么答（密钥被拒）。 */
  all: Answer | null = null;
  sessions = 0;
  /** 收到了先不答，占着那条流；`release` 才答。 */
  hold = false;
  private readonly held: (() => void)[] = [];
  private readonly servers: { server: http2.Http2Server; port: number; open: Set<http2.ServerHttp2Session> }[] = [];

  async start(): Promise<string> {
    for (const environment of ["production", "development"] as const) {
      // 真的苹果在第一条带有效令牌的请求成功之前只许一条流。
      const server = http2.createServer({ settings: { maxConcurrentStreams: 1 } });
      const open = new Set<http2.ServerHttp2Session>();
      server.on("session", (session) => { this.sessions++; open.add(session); session.on("close", () => open.delete(session)); session.on("error", () => {}); });
      server.on("stream", (stream, headers) => this.take(environment, stream, headers));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      this.servers.push({ server, port: (server.address() as AddressInfo).port, open });
    }
    return this.servers.map(({ port }) => `http://127.0.0.1:${port}`).join(",");
  }

  /** 端口不再接、在着的连接断掉。 */
  async down(): Promise<void> {
    for (const { server, open } of this.servers) {
      for (const session of open) session.destroy();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  async up(): Promise<void> {
    for (const { server, port } of this.servers) await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  }

  release(): void {
    this.hold = false;
    for (const answer of this.held.splice(0)) answer();
  }

  delivered(token: string): Pushed[] {
    return this.got.filter((one) => one.token === token && one.status === 200);
  }

  private take(environment: Pushed["environment"], stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders): void {
    let text = "";
    stream.on("error", () => {});
    stream.on("data", (chunk) => { text += chunk; });
    stream.on("end", () => {
      const token = String(headers[":path"]).replace("/3/device/", "");
      const jwt = String(headers.authorization).replace(/^bearer /, "");
      const answer: Answer = !validJwt(jwt) ? { status: 403, reason: "InvalidProviderToken" } : this.all ?? this.answers.get(token) ?? { status: 200 };
      const body = JSON.parse(text);
      this.got.push({ environment, token, headers: headers as Record<string, string>, body, shown: opened(body), bytes: Buffer.byteLength(text), status: answer.status, jwt });
      const respond = () => {
        stream.respond({ ":status": answer.status, "apns-id": String(headers["apns-id"]) });
        stream.end(answer.status === 200 ? "" : JSON.stringify({ reason: answer.reason, ...(answer.timestamp ? { timestamp: answer.timestamp } : {}) }));
        if (answer.status === 200) stream.session?.settings({ maxConcurrentStreams: 1_000 });
      };
      if (this.hold) this.held.push(respond);
      else respond();
    });
  }
}

/** 手机上显示的：解得开就是里面的，解不开就是外面那一句。 */
function opened(body: any): any {
  try { return phone.open(body.sealed); } catch { return body.aps.alert; }
}

function validJwt(jwt: string): boolean {
  const [head, claims, signature] = jwt.split(".");
  if (!head || !claims || !signature) return false;
  const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  const { alg, kid } = read(head);
  const { iss, iat } = read(claims);
  return alg === "ES256" && kid === KEY_ID && iss === TEAM_ID && Math.abs(Date.now() / 1000 - iat) < 3_600
    && verify("sha256", Buffer.from(`${head}.${claims}`), { key: pair.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
}

/**
 * 本机和 Hub 中间的一层。只看 `/_hub/notify`，别的（绑定、隧道升级）原样接过去。
 * pass 照转；down 掐断；lost 转给 Hub、但不把答复带回来；old 装成没有这个地址的老 Hub；slow 空着问的那一句先不答，等 `answer`。
 */
export class Between {
  mode: "pass" | "down" | "lost" | "old" | "slow" = "pass";
  private readonly waiting: (() => void)[] = [];
  target = 0;
  port = 0;
  readonly envelopes: { raw: string; request: HubNotifyRequest; notices: HubNotice[] }[] = [];
  private readonly http = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => void (async () => {
      const request = JSON.parse(raw) as HubNotifyRequest;
      const notices = JSON.parse(request.payload).notices as HubNotice[];
      if (this.mode === "old") return void res.writeHead(404, { "content-type": "text/plain" }).end("404 Not Found");
      this.envelopes.push({ raw, request, notices });
      const reply = await call(this.target, "POST", req.url!, { body: raw, headers: { "content-type": "application/json", host: String(req.headers.host) } }).catch(() => null);
      // 只丢带内容那一次的答复：空着问的那一句照常答，本机才会接着送内容。
      if (!reply || (this.mode === "lost" && notices.length)) return void req.socket.destroy();
      if (this.mode === "slow" && !notices.length) await new Promise<void>((resolve) => this.waiting.push(resolve));
      res.writeHead(reply.status, { "content-type": "application/json" }).end(reply.body);
    })());
  });
  private readonly front = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (first) => {
      if (first.toString("latin1").startsWith("POST /_hub/notify")) {
        if (this.mode === "down") return void socket.destroy();
        socket.pause();
        socket.unshift(first);
        this.http.emit("connection", socket);
        socket.resume();
        return;
      }
      const upstream = net.connect(this.target, "127.0.0.1", () => { upstream.write(first); socket.pipe(upstream).pipe(socket); });
      upstream.on("error", () => socket.destroy());
      upstream.on("close", () => socket.destroy());
      socket.on("close", () => upstream.destroy());
    });
  });

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.front.listen(0, "127.0.0.1", resolve));
    this.port = (this.front.address() as AddressInfo).port;
    return `http://127.0.0.1:${this.port}`;
  }

  /** 有几句空着问的正等着答复。 */
  get asking(): number { return this.waiting.length; }

  answer(): void {
    this.mode = "pass";
    for (const resolve of this.waiting.splice(0)) resolve();
  }

  stop(): void { this.front.close(); }

  /** 交到 Hub 那里的内容里出现过这几个字没有。 */
  carried(text: string): boolean { return this.envelopes.some((one) => one.raw.includes(text)); }
}

export const notice = (patch: Partial<HubNotice> = {}): HubNotice => ({
  id: randomUUID(), at: new Date().toISOString(), taskId: "task-1", projectId: "proj-1", kind: "failed", title: "标题", subtitle: "项目", body: "失败了", ...patch,
});

/** 这台机器签好的一封。`patch` 在签完之后改：伪造、改过的请求。 */
export function envelope(hub: Hub, machine: Machine, notices: HubNotice[], input: { bindingId?: string | null; ts?: number; payload?: string } = {}): HubNotifyRequest {
  const publicKey = createPublicKey(createPrivateKey(machine.privateKeyPem)).export({ type: "spki", format: "der" }).toString("base64");
  const { bindingId = null, ts = Date.now(), payload = JSON.stringify({ notices }) } = input;
  const nonce = randomBytes(16).toString("hex");
  const canonical = hubNotifyCanonical({
    hubHost: new URL(hub.url).host, ts, nonce, bindingId, fingerprint: createHash("sha256").update(Buffer.from(publicKey, "base64")).digest("hex"),
    payloadHash: createHash("sha256").update(payload).digest("hex"),
  });
  return { publicKey, bindingId, ts, nonce, payload, signature: sign(null, Buffer.from(canonical), createPrivateKey(machine.privateKeyPem)).toString("base64") };
}

export const notify = (hub: Hub, machine: Machine, notices: HubNotice[], input: Parameters<typeof envelope>[3] = {}): Promise<Reply> =>
  call(hub.port, "POST", "/_hub/notify", { body: envelope(hub, machine, notices, input) });
