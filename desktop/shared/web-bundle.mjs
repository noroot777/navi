// 发布流水线打 `navi-web-<版本>.tar.gz` 的那一段（docs/hub.md 5.2、11）：build-web 构建一次前端，publish 那一步
// 拿发布签名私钥签 manifest.json、打成包，放进同一个 Release。
//
// 包的格式由 Hub 那一头定（server/src/hub/web-bundle.ts 的 readWebBundle / verifyWebBundle、hub/tar.ts）。这里
// 不 import server 的代码：签名那一步握着私钥，只跑仓库自己的脚本和 node 内置模块，不装 npm 依赖、不跑第三方
// 代码。所以打包在这里另写了一份；`server/scripts/test-hub-release-bundle.ts` 钉住它和 server 的 packWebBundle
// 打出来的字节一模一样，Hub 的导入代码收得下、验得过。
//
// 用到的 shared 源码（web-build.ts、hub.ts）没有 import，node 的类型擦除直接跑。
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { WEB_BUNDLE_FILES_DIR, WEB_BUNDLE_MANIFEST, WEB_BUNDLE_SIGNATURE, serverPackageCanonical, webManifestCanonical } from "../../shared/src/hub.ts";
import { sha256Hex, webBuildManifest, webHashOf } from "../../shared/src/web-build.ts";

export { webBundleName } from "./release-assets.mjs";

const BLOCK = 512;

function header(name, size, type, prefix = "") {
  const block = Buffer.alloc(BLOCK);
  const put = (text, offset, length) => Buffer.from(text, "utf8").copy(block, offset, 0, length);
  const octal = (value, offset, length) => put(value.toString(8).padStart(length - 1, "0"), offset, length - 1);
  put(name, 0, 100);
  octal(0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  block.fill(" ", 148, 156);
  put(type, 156, 1);
  put("ustar\u000000", 257, 8);
  put(prefix, 345, 155);
  let sum = 0;
  for (const byte of block) sum += byte;
  put(`${sum.toString(8).padStart(6, "0")}\u0000 `, 148, 8);
  return block;
}

const pad = (size) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

function entryHeaders(path, size) {
  if (Buffer.byteLength(path) <= 100) return [header(path, size, "0")];
  const cut = path.lastIndexOf("/", 155);
  if (cut > 0 && Buffer.byteLength(path.slice(0, cut)) <= 155 && Buffer.byteLength(path.slice(cut + 1)) <= 100) {
    return [header(path.slice(cut + 1), size, "0", path.slice(0, cut))];
  }
  const body = `path=${path}\n`;
  let length = Buffer.byteLength(body) + 2;
  while (Buffer.byteLength(`${length} ${body}`) !== length) length = Buffer.byteLength(`${length} ${body}`);
  const record = Buffer.from(`${length} ${body}`, "utf8");
  return [header("././@PaxHeader", record.length, "x"), record, pad(record.length), header(path.slice(-100), size, "0")];
}

function packTarGz(entries) {
  const parts = [];
  for (const entry of entries) parts.push(...entryHeaders(entry.path, entry.data.length), entry.data, pad(entry.data.length));
  parts.push(Buffer.alloc(BLOCK * 2));
  return gzipSync(Buffer.concat(parts));
}

/**
 * 核对一份构建好的前端（`<web>/dist` + `<web>/build-manifest.json`）：逐文件重算，和身份文件一字不差才回它。
 * 构建到一半、被人改过、版本号不是这一版，都当场停 —— 官方包、桌面版和 Linux 服务器版里的必须是同一份。
 */
export function verifiedWebBuild(web, { version } = {}) {
  const manifest = JSON.parse(readFileSync(join(web, "build-manifest.json"), "utf8"));
  const actual = webBuildManifest(join(web, "dist"), { version: manifest.version, commit: manifest.commit });
  if (actual.webHash !== manifest.webHash || webHashOf(manifest.files ?? {}) !== manifest.webHash
    || JSON.stringify(Object.keys(actual.files)) !== JSON.stringify(Object.keys(manifest.files ?? {}).sort())) {
    throw new Error(`${web}/dist 和 build-manifest.json 对不上（按文件算出来是 ${actual.webHash.slice(0, 12)}，身份里记的是 ${String(manifest.webHash).slice(0, 12)}）`);
  }
  if (!actual.files["index.html"]) throw new Error(`${web}/dist 里没有 index.html`);
  if (version !== undefined && manifest.version !== version) throw new Error(`前端构建身份的版本是 ${manifest.version}，不是这一版 ${version}`);
  return manifest;
}

/** 与 server 的 packWebBundle 同一个形状、同一份字节：manifest.json、可选的 manifest.sig、files/<路径>（按路径排序）。 */
export function packWebBundle({ dist, manifest, signature }) {
  const manifestJson = JSON.stringify(manifest);
  const entries = [{ path: WEB_BUNDLE_MANIFEST, data: Buffer.from(manifestJson) }];
  if (signature) entries.push({ path: WEB_BUNDLE_SIGNATURE, data: Buffer.from(signature) });
  for (const rel of Object.keys(manifest.files).sort()) {
    const data = readFileSync(join(dist, ...rel.split("/")));
    if (sha256Hex(data) !== manifest.files[rel]) throw new Error(`${rel} 和构建身份对不上`);
    entries.push({ path: `${WEB_BUNDLE_FILES_DIR}/${rel}`, data });
  }
  return packTarGz(entries);
}

/** 发布签名私钥（PKCS#8 PEM，ed25519）对应的公钥，SPKI DER 的 base64 —— 和 server/src/hub/release-key.ts 里的写法一样。 */
export function releasePublicKeyOf(privateKeyPem) {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error(`发布签名私钥要是 ed25519，这把是 ${key.asymmetricKeyType}`);
  return createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64");
}

/** 发布签名私钥，先核对它和编进 Hub 的公钥是一对。 */
function releaseSigner(privateKeyPem, expectedPublicKey) {
  if (releasePublicKeyOf(privateKeyPem) !== expectedPublicKey) {
    throw new Error("发布签名私钥和编进 Hub 的公钥（server/src/hub/release-key.ts）不是一对：用这把签出来的包每台 Hub 都会拒收。核对 NAVI_WEB_RELEASE_SIGNING_KEY");
  }
  return (text) => {
    const signature = sign(null, Buffer.from(text), createPrivateKey(privateKeyPem));
    const check = createPublicKey({ key: Buffer.from(expectedPublicKey, "base64"), format: "der", type: "spki" });
    if (!verify(null, Buffer.from(text), check, signature)) throw new Error("签出来的签名自己都验不过");
    return signature.toString("base64");
  };
}

/** Linux 服务器版那个包的 `.sig`：签的是文件名和 sha256，内容是 base64 的 ed25519 签名加一个换行。重跑一字不差。 */
export const serverPackageSignature = ({ name, sha256, privateKeyPem, expectedPublicKey }) =>
  `${releaseSigner(privateKeyPem, expectedPublicKey)(serverPackageCanonical(name, sha256))}\n`;

/**
 * 签名并打出官方包。私钥对应的公钥必须就是编进 Hub 的那一把（`expectedPublicKey`）：拿错了钥匙签出来的包，
 * 每台 Hub 都会当成「被改过」拒收，宁可在发布前停下。ed25519 签名是确定的，同一份前端、同一把钥匙重跑签出
 * 来的包一字不差（重跑发布时草稿里已有的那份照样核对得上）。
 */
export function signedWebBundle({ web, version, privateKeyPem, expectedPublicKey }) {
  const manifest = verifiedWebBuild(web, { version });
  const signature = releaseSigner(privateKeyPem, expectedPublicKey)(webManifestCanonical(JSON.stringify(manifest)));
  return { bundle: packWebBundle({ dist: join(web, "dist"), manifest, signature }), manifest };
}
