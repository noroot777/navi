// 构建完成后算出前端产物的身份（web/vite/build-manifest.ts，docs/hub.md 5.1）。真跑 vite build，
// 插件和留旧分块那一个（asset-retention.ts）照正式配置一起挂：
//   · 构建完 `build-manifest.json` 落在 dist 外面，干净目录里构建时描述 dist 的全部文件；
//   · 同样的源码再构建一次，指纹不变；改了源码，指纹变；
//   · 目录里留着以前构建的旧分块时，指纹和干净目录里构建的一样，旧分块不进文件清单、但还留在 dist 里；
//   · 构建失败：上一份身份被删掉，不留一份说错的；
//   · 版本号：发布构建取 NAVI_RELEASE_VERSION，源码构建是 dev+<短提交号>，拿不到提交号是 dev。
//
// 跑法：npm -w web run test:build-manifest
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, type Plugin } from "vite";
import { webBuildManifest } from "@navi/shared/web-build";
import { WEB_BUILD_MANIFEST_FILE } from "@navi/shared/web-identity";
import { retainPreviousAssets } from "../vite/asset-retention.ts";
import { buildLabel, buildManifestPlugin } from "../vite/build-manifest.ts";

// 取真实路径：macOS 的临时目录是 /var → /private/var 的软链，vite 拿两种写法拼出相对路径会越出 root。
const temporary = realpathSync(mkdtempSync(join(tmpdir(), "navi-build-manifest-")));
const root = join(temporary, "used");
const clean = join(temporary, "clean");
mkdirSync(root);
mkdirSync(clean);
const manifestFile = join(root, WEB_BUILD_MANIFEST_FILE);
const dist = join(root, "dist");

function source(entry: string, lazy = "one", dir = root): void {
  writeFileSync(join(dir, "index.html"), "<!doctype html><html><head></head><body><script type=\"module\" src=\"/main.js\"></script></body></html>\n");
  writeFileSync(join(dir, "main.js"), `${entry}import("./lazy.js").then((m) => m.show());\n`);
  writeFileSync(join(dir, "lazy.js"), `export const show = () => console.log(${JSON.stringify(lazy)});\n`);
}

async function viteBuild(extra: Plugin[] = [], dir = root): Promise<void> {
  await build({
    root: dir, configFile: false, logLevel: "silent",
    plugins: [...extra, retainPreviousAssets(), buildManifestPlugin()],
    build: { outDir: "dist" },
  });
}

const manifest = (dir = root) => JSON.parse(readFileSync(join(dir, WEB_BUILD_MANIFEST_FILE), "utf8")) as { version: string; commit: string | null; webHash: string; files: Record<string, string> };

try {
  source("document.body.textContent = 'one';\n");
  await viteBuild();
  assert.ok(existsSync(manifestFile), "构建完写出身份");
  assert.ok(!existsSync(join(dist, WEB_BUILD_MANIFEST_FILE)), "身份不进 dist");
  const first = manifest();
  const actual = webBuildManifest(dist, { version: first.version, commit: first.commit });
  assert.deepEqual(first, actual, "干净目录里构建，身份描述的就是 dist 的全部文件（含留旧分块那一步写的入口清单）");
  assert.ok(Object.keys(first.files).includes("index.html") && Object.keys(first.files).some((f) => f.startsWith("assets/")));

  await viteBuild();
  assert.equal(manifest().webHash, first.webHash, "同样的源码再构建一次，指纹不变");

  source("document.body.textContent = 'two';\n", "two");
  await viteBuild();
  const second = manifest();
  assert.notEqual(second.webHash, first.webHash, "改了源码，指纹变");

  const lazyOf = (files: Record<string, string>) => Object.keys(files).filter((file) => file.startsWith("assets/lazy-"));
  const [oldLazy] = lazyOf(first.files);
  assert.ok(oldLazy && existsSync(join(dist, oldLazy)), "上一次的懒加载分块还留在 dist 里，给没刷新的旧页面用");
  assert.equal(lazyOf(second.files).length, 1);
  assert.ok(!Object.hasOwn(second.files, oldLazy), "留着的旧分块不算这一份的文件");
  source("document.body.textContent = 'two';\n", "two", clean);
  await viteBuild([], clean);
  assert.deepEqual(second.files, manifest(clean).files);
  assert.equal(second.webHash, manifest(clean).webHash, "留着旧分块的目录和干净目录，同一份源码是同一个指纹");

  // 两种失败都要落空：编译期（源码写错）和生成期（vite 这时照样调 closeBundle，还不带错误）。
  source("document.body.textContent = ;\n");
  await assert.rejects(viteBuild());
  assert.ok(!existsSync(manifestFile), "编译失败不留上一份身份");
  source("document.body.textContent = 'three';\n");
  await viteBuild();
  assert.ok(existsSync(manifestFile));
  await assert.rejects(viteBuild([{ name: "fail-late", generateBundle() { throw new Error("late"); } }]));
  assert.ok(!existsSync(manifestFile), "生成阶段失败也不留身份");

  assert.deepEqual(buildLabel({ NAVI_RELEASE_VERSION: "0.4.0" }, "a".repeat(40)), { version: "0.4.0", commit: "a".repeat(40) });
  assert.deepEqual(buildLabel({}, "0123456789abcdef0123456789abcdef01234567"),
    { version: "dev+0123456", commit: "0123456789abcdef0123456789abcdef01234567" });
  assert.deepEqual(buildLabel({ NAVI_RELEASE_VERSION: " " }, null), { version: "dev", commit: null });

  console.log("test-build-manifest: ok");
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
