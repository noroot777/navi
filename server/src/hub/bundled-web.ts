// Hub 启动时收进产物仓库的两样东西（docs/hub.md 10.1）：
//
//  · **它自己的那份前端**（安装目录里的 web/dist + web/build-manifest.json）。没登录的人、还没绑本机的人看到的
//    登录页和「绑定本机」就是它。它是 Hub 自己的代码，和装 Hub 的那个包一起来，所以不要求发布签名。
//  · **发布包里预置的最近几个版本**（`web-builds/*.tar.gz`），升级时顺带补齐。这些照常要验发布签名。
//
// 走的都是仓库那一段导入代码：已经在的只追加来源，不重复存。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { WEB_BUILD_MANIFEST_FILE, isWebHash, type WebBuildManifest } from "@navi/shared/web-identity";
import { CODE_DIR } from "../data-root.js";
import { releasePublicKey } from "./release-key.js";
import type { WebStore } from "./web-store.js";

/**
 * 收 Hub 自己那份前端，回它的指纹。没有（源码检出没构建过）、对不上（正在重新构建）、仓库锁一直被占着都回
 * null，并说一声（`quiet`：后台重试时不再每次都说）。
 */
export async function seedBundledWeb(store: WebStore, webRoot = join(CODE_DIR, "web"), options: { quiet?: boolean } = {}): Promise<string | null> {
  const manifestFile = join(webRoot, WEB_BUILD_MANIFEST_FILE);
  if (!existsSync(manifestFile) || !existsSync(join(webRoot, "dist", "index.html"))) {
    if (!options.quiet) console.warn("[navi] Hub：安装目录里没有构建好的前端（web/dist + web/build-manifest.json），没登录的人会看到一页说明");
    return null;
  }
  try {
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as WebBuildManifest;
    if (!isWebHash(manifest.webHash)) throw new Error("build-manifest.json 里没有指纹");
    const outcome = await store.importBundled(join(webRoot, "dist"), manifest);
    if (!outcome.already) console.log(`[navi] Hub：收进了自带的前端 ${manifest.version}（${manifest.webHash.slice(0, 12)}）`);
    return outcome.build.webHash;
  } catch (error) {
    if (!options.quiet) console.warn(`[navi] Hub：自带的前端没收进来：${(error as Error).message}`);
    return null;
  }
}

/** 收发布包里预置的产物。一个包坏了不影响别的，各自说一声。 */
export async function seedPackagedWebBuilds(store: WebStore, dir = join(CODE_DIR, "web-builds")): Promise<void> {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".tar.gz")).sort()) {
    try {
      const outcome = await store.importBundle(readFileSync(join(dir, name)), { allowUnsigned: false, releasePublicKey: releasePublicKey(), source: "bundled", by: "" });
      if (!outcome.already) console.log(`[navi] Hub：收进了预置的前端 ${outcome.claim.version}（${name}）`);
    } catch (error) {
      console.warn(`[navi] Hub：预置的前端 ${name} 没收进来：${(error as Error).message}`);
    }
  }
}
