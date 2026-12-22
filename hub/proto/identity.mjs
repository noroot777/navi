// 本机机器身份(ed25519)与隧道握手的签名原语。正式实现直接用 server/src/handoff-identity.ts
// 那对密钥;原型不接 server,所以这里照它的形状另做一份:指纹 = SPKI DER 的 sha256。
import { createHash, generateKeyPairSync, createPrivateKey, createPublicKey, sign, verify, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const fingerprintOf = (publicKeyB64) => createHash("sha256").update(Buffer.from(publicKeyB64, "base64")).digest("hex");
export const newNonce = () => randomBytes(16).toString("hex");

export function loadOrCreateIdentity(file) {
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const id = {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: pub,
    fingerprint: fingerprintOf(pub),
  };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(id, null, 2), { mode: 0o600 });
  return id;
}

export const signWith = (id, canonical) => sign(null, Buffer.from(canonical), createPrivateKey(id.privateKeyPem)).toString("base64");

export function verifyWith(publicKeyB64, canonical, sigB64) {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyB64, "base64"), format: "der", type: "spki" });
    return verify(null, Buffer.from(canonical), key, Buffer.from(sigB64, "base64"));
  } catch {
    return false;
  }
}

/**
 * 握手签的是「我要连哪台 Hub、什么时候、哪个一次性数、报的什么版本」。带上 Hub 的主机名,
 * 这份签名就拿不到别的 Hub 去重放;时间窗 + nonce 挡住同一台 Hub 上的重放。
 */
export const tunnelCanonical = ({ hubHost, ts, nonce, version, webHash }) =>
  ["navi-hub-tunnel-v1", hubHost, ts, nonce, version, webHash].join("\n");

export const bindCanonical = ({ hubHost, ts, nonce, code }) =>
  ["navi-hub-bind-v1", hubHost, ts, nonce, code].join("\n");

/** 打包前端产物用的发布签名(正式实现:发布流水线持有私钥,公钥编进 Hub)。 */
export const webManifestCanonical = (manifestJson) => `navi-web-manifest-v1\n${manifestJson}`;
