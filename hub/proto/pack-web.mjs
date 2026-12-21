#!/usr/bin/env node
// 把一个 web/dist 打成 Hub 能导入的产物包:manifest.json(版本、逐文件 hash、webHash)+ 可选发布签名 + files/。
// 正式实现挂在发布流水线上,与 dmg / exe 一起作为 navi-web-<版本>.tar.gz 发到 GitHub Release。
//
//   node pack-web.mjs <dist 目录> <版本> <输出.tar.gz> [--key 发布私钥.pem]
//   node pack-web.mjs --gen-key <私钥.pem> <公钥.b64>
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { manifestForDir } from "./web-store.mjs";
import { webManifestCanonical } from "./identity.mjs";

const args = process.argv.slice(2);
if (args[0] === "--gen-key") {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(args[1], privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  writeFileSync(args[2], publicKey.export({ type: "spki", format: "der" }).toString("base64"));
  process.exit(0);
}
const [dist, version, out] = args;
const keyIdx = args.indexOf("--key");
const manifest = manifestForDir(dist, version);
const manifestJson = JSON.stringify(manifest);
const stage = mkdtempSync(join(tmpdir(), "navi-web-"));
try {
  cpSync(dist, join(stage, "files"), { recursive: true });
  writeFileSync(join(stage, "manifest.json"), manifestJson);
  if (keyIdx >= 0) {
    const key = createPrivateKey(readFileSync(args[keyIdx + 1]));
    writeFileSync(join(stage, "manifest.sig"), sign(null, Buffer.from(webManifestCanonical(manifestJson)), key).toString("base64"));
  }
  execFileSync("tar", ["-czf", resolve(out), "-C", stage, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  console.log(JSON.stringify({ version, webHash: manifest.webHash, files: Object.keys(manifest.files).length, signed: keyIdx >= 0, out }));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
