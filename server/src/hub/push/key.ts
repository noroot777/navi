// 苹果的推送密钥（docs/hub.md 17.2）：落在 Hub 库文件旁的 `<db>.apns.json`（0600），做法和理由同飞书凭证（im/config.ts）——
// 不进设置表（会随设置接口回出去），不走环境变量（子进程会继承），换一份库就是另一台实例、自然没有这把密钥。
//
// 私钥只进不出：读得到它的只有签令牌的 apns.ts。这里的报错一律自己写，不带底层原话 —— 解析器的报错可能引一段输入。
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createPrivateKey, randomBytes, type KeyObject } from "node:crypto";
import { dirname } from "node:path";
import { resolveNaviDbFile } from "../../db/path.js";

/** `updatedAt` 每存一次都不同，兼作「是哪一把」的版本号。 */
export type PushKey = { keyId: string; teamId: string; updatedAt: string; privateKey: KeyObject };

export type PushKeyRead = { kind: "missing" } | { kind: "broken"; error: string } | { kind: "ok"; key: PushKey };

export class PushKeyError extends Error {}

const ID_RE = /^[A-Z0-9]{10}$/;

export const pushKeyPath = (): string => `${resolveNaviDbFile()}.apns.json`;

/** 苹果给的 `.p8` 是 PKCS#8 的 EC P-256 私钥。别的（证书、RSA、公钥、改坏的）都不收。 */
function parsePrivateKey(p8: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: p8, format: "pem" });
  } catch {
    throw new PushKeyError("这个文件不是苹果的推送密钥：要的是从开发者后台下载的 .p8 文件");
  }
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new PushKeyError("这把密钥的类型不对：苹果的推送密钥是 P-256 的");
  }
  return key;
}

export function readPushKey(path = pushKeyPath()): PushKeyRead {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { kind: "missing" } : { kind: "broken", error: `推送密钥文件读不了（${code ?? "未知错误"}）` };
  }
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (raw.version !== 1 || typeof raw.p8 !== "string" || typeof raw.keyId !== "string" || typeof raw.teamId !== "string" || typeof raw.updatedAt !== "string") {
      return { kind: "broken", error: "推送密钥文件的格式不认识，重新上传一次" };
    }
    return { kind: "ok", key: { keyId: raw.keyId, teamId: raw.teamId, updatedAt: raw.updatedAt, privateKey: parsePrivateKey(raw.p8) } };
  } catch {
    return { kind: "broken", error: "推送密钥文件坏了，重新上传一次" };
  }
}

/** `p8` 不给 = 沿用已经存着的那一把，只改两个编号。先写临时文件再换名：写到一半断了，原来那份还在。 */
export function writePushKey(input: { p8?: string; keyId: string; teamId: string }, path = pushKeyPath()): void {
  const keyId = input.keyId.trim();
  const teamId = input.teamId.trim();
  if (!ID_RE.test(keyId)) throw new PushKeyError("Key ID 是 10 位大写字母和数字");
  if (!ID_RE.test(teamId)) throw new PushKeyError("Team ID 是 10 位大写字母和数字");
  let privateKey: KeyObject;
  if (input.p8) privateKey = parsePrivateKey(input.p8);
  else {
    const current = readPushKey(path);
    if (current.kind !== "ok") throw new PushKeyError("要选 .p8 密钥文件");
    privateKey = current.key.privateKey;
  }
  const p8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const part = `${path}.${randomBytes(6).toString("hex")}.part`;
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(part, JSON.stringify({ version: 1, keyId, teamId, p8, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600, flag: "wx" });
    try { chmodSync(part, 0o600); } catch { /* 文件系统不支持权限位 */ }
    renameSync(part, path);
  } catch (error) {
    rmSync(part, { force: true });
    throw new PushKeyError(`推送密钥没存下来（${(error as NodeJS.ErrnoException).code ?? "未知错误"}）：看看 Hub 的数据目录写不写得进`);
  }
}

export function clearPushKey(path = pushKeyPath()): void {
  rmSync(path, { force: true });
}
