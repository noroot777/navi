// 算前端产物的身份（docs/hub.md 5.1）。构建（web/vite/build-manifest.ts）、本机服务、Hub 的产物仓库
// 三处都用这一份，算法与原型 hub/proto/web-store.mjs 的 webHashOf 一致：只由「路径 + 文件 sha256」
// 决定，与修改时间、遍历顺序、打包方式无关，所以任何一方拿到同一份文件都能独立算出同一个值。
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { WebBuildManifest } from "./web-identity.ts";

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** `dir` 底下全部文件的相对路径（`/` 分隔），一个不排除 —— 点开头的也算，产物里有什么就算什么。 */
function walk(dir: string, prefix = "", out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(join(dir, name)).isDirectory()) walk(join(dir, name), rel, out);
    else out.push(rel);
  }
  return out;
}

export function webHashOf(files: Readonly<Record<string, string>>): string {
  const hash = createHash("sha256");
  for (const path of Object.keys(files).sort()) hash.update(`${path}\0${files[path]}\n`);
  return hash.digest("hex");
}

/** `skip` 只有构建那一处用：dist 里留着的旧分块不属于这一份（web/vite/asset-retention.ts）。 */
export function webBuildManifest(
  dist: string, label: { version: string; commit: string | null }, skip: (rel: string) => boolean = () => false,
): WebBuildManifest {
  const files: Record<string, string> = {};
  for (const rel of walk(dist).sort()) if (!skip(rel)) files[rel] = sha256Hex(readFileSync(join(dist, rel)));
  return { version: label.version, commit: label.commit, webHash: webHashOf(files), files };
}
