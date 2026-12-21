// 本机这份前端打成产物包（docs/hub.md 5.5）：「把这份前端传到 Hub」和「导出前端包」用的是同一份，形状和官方包
// 一样，只是没有 `manifest.sig`。打包按构建身份逐个核 sha256（hub/web-bundle.ts packWebBundle）：构建到一半打出来
// 的包对不上身份，当场报错，不交出一份说错的。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WEB_BUILD_MANIFEST_FILE, isWebHash, type WebBuildManifest } from "@navi/shared/web-identity";
import { packWebBundle } from "../hub/web-bundle.js";
import { WEB_ROOT } from "../web-build.js";

export class WebPackError extends Error {}

function readManifest(): WebBuildManifest {
  let manifest: WebBuildManifest;
  try {
    manifest = JSON.parse(readFileSync(join(WEB_ROOT, WEB_BUILD_MANIFEST_FILE), "utf8")) as WebBuildManifest;
  } catch {
    throw new WebPackError("这台 Navi 的前端没有构建身份（web/build-manifest.json）：先 npm -w web run build");
  }
  if (!manifest || typeof manifest.version !== "string" || !isWebHash(manifest.webHash) || !manifest.files || typeof manifest.files !== "object") {
    throw new WebPackError("web/build-manifest.json 的形状不对：重新 npm -w web run build");
  }
  return manifest;
}

/** 导出的文件名：`navi-web-<版本>-<指纹前 12 位>.tar.gz`。版本里的 `+` 换成 `-`，文件名里不放它。 */
export const exportNameOf = (version: string, webHash: string): string =>
  `navi-web-${version.replace(/[^0-9A-Za-z.-]/g, "-")}-${webHash.slice(0, 12)}.tar.gz`;

export const importCommandOf = (name: string): string => `navi hub import-web --allow-unsigned ${name}`;

export function packLocalWeb(): { bundle: Buffer; manifest: WebBuildManifest; name: string } {
  const manifest = readManifest();
  let bundle: Buffer;
  try {
    bundle = packWebBundle({ dist: join(WEB_ROOT, "dist"), manifest });
  } catch (error) {
    throw new WebPackError((error as Error).message);
  }
  return { bundle, manifest, name: exportNameOf(manifest.version, manifest.webHash) };
}
