// 通知内容的加密（docs/hub.md 17.5）：HPKE（RFC 9180）的基本模式，X25519 + HKDF-SHA256 + ChaCha20-Poly1305，每条单独封一次。
// 手机那边是系统自带的 CryptoKit `HPKE.Recipient`（ios/Shared/Seal.swift）。Node 没有现成的 HPKE，这里照 RFC 用自带的几样拼出来；
// 对得上 RFC 附录 A.2 的向量（test:hub-push-relay）和 CryptoKit（test:ios）。
import { createCipheriv, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, type KeyObject } from "node:crypto";

export const SEAL_INFO = "navi-push-v1";
/** 封好的比原文多出来的：临时公钥 32 字节、校验 16 字节。 */
export const SEAL_OVERHEAD = 48;

const NONE = Buffer.alloc(0);
const VERSION = Buffer.from("HPKE-v1");

/** RFC 9180 第 4 节的 LabeledExtract、LabeledExpand。`suite` 把用途和选的算法写进每一次派生。 */
const labeled = (suite: Buffer) => ({
  extract: (salt: Buffer, label: string, ikm: Buffer): Buffer =>
    createHmac("sha256", salt).update(Buffer.concat([VERSION, suite, Buffer.from(label), ikm])).digest(),
  /** `length` 都不超过 32，HKDF-Expand 只有一段。 */
  expand: (prk: Buffer, label: string, info: Buffer, length: number): Buffer =>
    createHmac("sha256", prk).update(Buffer.concat([Buffer.from([0, length]), VERSION, suite, Buffer.from(label), info, Buffer.from([1])])).digest().subarray(0, length),
});
/** 0x0020 = X25519，0x0001 = HKDF-SHA256，0x0003 = ChaCha20-Poly1305。 */
const kem = labeled(Buffer.from("KEM\x00\x20", "latin1"));
const hpke = labeled(Buffer.from("HPKE\x00\x20\x00\x01\x00\x03", "latin1"));

const rawOf = (key: KeyObject): Buffer => Buffer.from(key.export({ format: "jwk" }).x!, "base64url");

/** 手机给的公钥。形状不对回 null。 */
export function sealKeyOf(base64: string): KeyObject | null {
  const raw = Buffer.from(base64, "base64");
  if (raw.length !== 32 || raw.toString("base64") !== base64) return null;
  try {
    const key = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: raw.toString("base64url") }, format: "jwk" });
    // 几个阶很小的点会让共享密钥恒为零，谁都解得开：算不出来就不收。
    diffieHellman({ privateKey: generateKeyPairSync("x25519").privateKey, publicKey: key });
    return key;
  } catch {
    return null;
  }
}

/** 临时公钥接着密文。`info`、`aad`、`ephemeral` 只有对测试向量时才给。 */
export function seal(plaintext: Buffer, to: KeyObject, options: { info?: Buffer; aad?: Buffer; ephemeral?: { publicKey: KeyObject; privateKey: KeyObject } } = {}): Buffer {
  const { info = Buffer.from(SEAL_INFO), aad = NONE, ephemeral = generateKeyPairSync("x25519") } = options;
  const enc = rawOf(ephemeral.publicKey);
  const dh = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: to });
  const shared = kem.expand(kem.extract(NONE, "eae_prk", dh), "shared_secret", Buffer.concat([enc, rawOf(to)]), 32);
  const context = Buffer.concat([Buffer.from([0]), hpke.extract(NONE, "psk_id_hash", NONE), hpke.extract(NONE, "info_hash", info)]);
  const secret = hpke.extract(shared, "secret", NONE);
  const cipher = createCipheriv("chacha20-poly1305", hpke.expand(secret, "key", context, 32), hpke.expand(secret, "base_nonce", context, 12), { authTagLength: 16 });
  cipher.setAAD(aad, { plaintextLength: plaintext.length });
  return Buffer.concat([enc, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}
