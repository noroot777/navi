// 构建完成之后算出这份前端的身份，写到 `web/build-manifest.json`（docs/hub.md 5.1）。
//
// 写在 `dist` **外面**：身份描述的是 `dist` 里这次构建产出的文件，写进去就改了内容、指纹又对不上。
// 前端代码里也不编进指纹（同一个循环），页面靠交出文档的一方盖的 meta 知道自己是哪一份。
//
// 做成构建插件而不是 build 脚本末尾再跑一步：凡是 `vite build`（不管从哪条命令进来）都会产出它，
// 不会出现「dist 换了、身份还是上一次的」。所以开工先删掉上一份，构建失败就不写 —— 没有身份
// 好过一份说错的身份：本机据此报指纹，Hub 据此挑页面。
//
// 写在 writeBundle（排最后、等前面的都跑完）而不是 closeBundle：vite 构建失败时照样调 closeBundle，
// 而且不带错误（本机实测 vite 6：生成阶段报错，buildEnd、renderError 都没收到错误）；writeBundle 只在
// 文件全部写完之后才有。排最后是为了等 retainPreviousAssets 写好入口清单；它给旧页面留着的旧分块
// 不算进来，所以同一份源码不管目录里构建过几次，指纹都和干净目录里构建的一样。前面哪个插件的 writeBundle 抛了，这一步也不会跑。
import { execFileSync } from "node:child_process";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";
import { readEnv } from "@navi/shared/env-names";
import { webBuildManifest } from "@navi/shared/web-build";
import { WEB_BUILD_MANIFEST_FILE } from "@navi/shared/web-identity";
import { isRetainedAsset } from "./asset-retention.ts";

function gitCommit(root: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

/** 正式发布构建由 release.yml 把 `inputs.version` 交进 `NAVI_RELEASE_VERSION`；其余都是源码构建。 */
export function buildLabel(env: NodeJS.ProcessEnv, commit: string | null): { version: string; commit: string | null } {
  const release = readEnv(env, "NAVI_RELEASE_VERSION")?.trim();
  if (release) return { version: release, commit };
  return { version: commit ? `dev+${commit.slice(0, 7)}` : "dev", commit };
}

export function buildManifestPlugin(): Plugin {
  let root = "";
  const target = () => join(root, WEB_BUILD_MANIFEST_FILE);
  return {
    name: "navi:build-manifest",
    apply: "build",
    configResolved(config) {
      root = config.root;
    },
    buildStart() {
      rmSync(target(), { force: true });
    },
    writeBundle: {
      order: "post",
      sequential: true,
      handler(options, bundle) {
        if (!options.dir) return;
        const manifest = webBuildManifest(options.dir, buildLabel(process.env, gitCommit(root)), (rel) => isRetainedAsset(rel, bundle));
        // 先写临时文件再改名：服务端随时会读它，读到的要么是没有、要么是完整的这一份。
        const partial = `${target()}.${process.pid}.tmp`;
        writeFileSync(partial, `${JSON.stringify(manifest, null, 2)}\n`);
        renameSync(partial, target());
      },
    },
  };
}
