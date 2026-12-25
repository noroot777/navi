// 前端产物包（docs/hub.md 5.2）：`navi-web-<版本>.tar.gz` = `manifest.json` + 可选的 `manifest.sig` + `files/…`。
//
// `manifest.json` 就是构建时写的 `web/build-manifest.json`（版本、提交号、逐文件 sha256、整体 webHash）。
// 打包的三处共用这一份：发布流水线打官方包、本机设置里「上传界面」和「导出界面」（5.5）、
// 回归测试做夹具。Hub 导入时用 verifyWebBundle 逐项核对，全部通过才交给产物仓库发布。
import { verify, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WEB_BUNDLE_FILES_DIR, WEB_BUNDLE_MANIFEST, WEB_BUNDLE_SIGNATURE, webManifestCanonical } from "@navi/shared/hub";
import { sha256Hex, webHashOf } from "@navi/shared/web-build";
import { isWebHash, type WebBuildManifest } from "@navi/shared/web-identity";
import { packTarGz, unpackTarGz, TarError } from "./tar.js";

export class WebBundleError extends Error {}

export type WebBundle = {
  /** manifest.json 的原始文本：签名签的是这些字节，不是重新序列化过的。 */
  manifestJson: string;
  manifest: WebBuildManifest;
  signature: string | null;
  /** `web/dist` 里的相对路径 → 内容。 */
  files: Map<string, Buffer>;
};

/** 产物里的相对路径：不许绝对路径、`..`、空段、反斜杠。 */
export const isSafeBundlePath = (path: string): boolean =>
  path.length > 0 && path.length <= 1024 && !path.startsWith("/") && !/[\\\u0000]/.test(path)
  && !path.split("/").some((part) => part === "" || part === "." || part === "..");

/**
 * 把一份 `web/dist` 按它的 manifest 打成包。只装 manifest 列着的文件，边读边核 sha256：构建到一半、dist
 * 正在被改写时打出来的包对不上身份，宁可当场报错，也不交出一份说错的。
 */
export function packWebBundle(input: { dist: string; manifest: WebBuildManifest; signature?: string }): Buffer {
  const manifestJson = JSON.stringify(input.manifest);
  const entries = [{ path: WEB_BUNDLE_MANIFEST, data: Buffer.from(manifestJson) }];
  if (input.signature) entries.push({ path: WEB_BUNDLE_SIGNATURE, data: Buffer.from(input.signature) });
  for (const rel of Object.keys(input.manifest.files).sort()) {
    const data = readFileSync(join(input.dist, ...rel.split("/")));
    if (sha256Hex(data) !== input.manifest.files[rel]) throw new WebBundleError(`${rel} 和构建身份对不上：前端正在重新构建？构建完再打包`);
    entries.push({ path: `${WEB_BUNDLE_FILES_DIR}/${rel}`, data });
  }
  return packTarGz(entries);
}

/** 解包并卡形状。内容对不对（签名、逐文件 hash）由 verifyWebBundle 判。 */
export function readWebBundle(gz: Buffer): WebBundle {
  let entries;
  try {
    entries = unpackTarGz(gz);
  } catch (error) {
    throw new WebBundleError(error instanceof TarError ? error.message : `包解不开：${(error as Error).message}`);
  }
  let manifestJson: string | null = null;
  let signature: string | null = null;
  const files = new Map<string, Buffer>();
  const prefix = `${WEB_BUNDLE_FILES_DIR}/`;
  for (const entry of entries) {
    if (entry.path === WEB_BUNDLE_MANIFEST) manifestJson = entry.data.toString("utf8");
    else if (entry.path === WEB_BUNDLE_SIGNATURE) signature = entry.data.toString("utf8").trim();
    else if (entry.path.startsWith(prefix)) {
      const rel = entry.path.slice(prefix.length);
      if (!isSafeBundlePath(rel)) throw new WebBundleError(`包里有越界路径：${entry.path}`);
      if (files.has(rel)) throw new WebBundleError(`包里同一个文件出现了两次：${rel}`);
      files.set(rel, entry.data);
    } else {
      throw new WebBundleError(`包里有 manifest 之外的东西：${entry.path}`);
    }
  }
  if (manifestJson === null) throw new WebBundleError("包里没有 manifest.json");
  let manifest: WebBuildManifest;
  try {
    manifest = JSON.parse(manifestJson) as WebBuildManifest;
  } catch {
    throw new WebBundleError("manifest.json 不是合法的 JSON");
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)
    || typeof manifest.version !== "string" || !manifest.version || !isWebHash(manifest.webHash)
    || !manifest.files || typeof manifest.files !== "object" || Array.isArray(manifest.files)) {
    throw new WebBundleError("manifest.json 形状不对：要有 version、webHash、files");
  }
  return { manifestJson, manifest, signature, files };
}

/** 发布签名（ed25519，公钥是 SPKI DER 的 base64）签的是不是这段内容。 */
export function verifySigned(publicKeyB64: string, canonical: string, signature: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyB64, "base64"), format: "der", type: "spki" });
    return verify(null, Buffer.from(canonical), key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

export const verifyRelease = (publicKeyB64: string, manifestJson: string, signature: string): boolean =>
  verifySigned(publicKeyB64, webManifestCanonical(manifestJson), signature);

/**
 * 逐项核对，全部通过才算这份包可以发布：签名（没有签名就要调用方显式 allowUnsigned）、不许多文件少文件、
 * 不许路径越界、每个文件的 hash、整体 webHash、得有 index.html。回「验过发布签名没有」。
 */
export function verifyWebBundle(bundle: WebBundle, options: { releasePublicKey: string; allowUnsigned: boolean }): { signed: boolean } {
  let signed = false;
  if (bundle.signature) {
    if (!verifyRelease(options.releasePublicKey, bundle.manifestJson, bundle.signature)) {
      throw new WebBundleError("发布签名验不过：这个包不是官方发布的，或者被改过");
    }
    signed = true;
  } else if (!options.allowUnsigned) {
    throw new WebBundleError("这个包没有发布签名。自己构建的前端要管理员加 --allow-unsigned 显式导入");
  }
  const declared = Object.keys(bundle.manifest.files).sort();
  if (!declared.every(isSafeBundlePath)) throw new WebBundleError("manifest 里有越界路径");
  const actual = [...bundle.files.keys()].sort();
  if (actual.length !== declared.length || actual.some((path, i) => path !== declared[i])) {
    throw new WebBundleError("包里的文件与 manifest 列的不一致");
  }
  for (const rel of declared) {
    if (sha256Hex(bundle.files.get(rel)!) !== bundle.manifest.files[rel]) throw new WebBundleError(`文件内容与 manifest 不符：${rel}`);
  }
  if (webHashOf(bundle.manifest.files) !== bundle.manifest.webHash) throw new WebBundleError("manifest 的 webHash 与逐文件算出来的不一致");
  if (!bundle.files.has("index.html")) throw new WebBundleError("包里没有 index.html");
  return { signed };
}
