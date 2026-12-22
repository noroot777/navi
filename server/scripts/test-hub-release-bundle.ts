// 发布流水线打的前端产物包（desktop/shared/web-bundle.mjs）和 Hub 那一头（hub/web-bundle.ts、hub/tar.ts）是同一个格式
// （docs/hub.md 5.2、11）：
//   · 不签名、签名两种，发布那边打出来的字节和 server 的 packWebBundle 一模一样（长路径走 ustar prefix、再长走 pax 也一样）
//   · 签好的官方包 Hub 收得下：readWebBundle + verifyWebBundle 验签通过；换一把钥匙签不出来（发布前就停）
//   · Linux 服务器版预置在 app/web-builds/ 里的包，Hub 启动时按官方签名收进产物仓库（seedPackagedWebBuilds）
//   · 发布地址里的文件名就是 Release 里放的那个名字；编进 Hub 的公钥和发布那边算公钥是同一种写法
//   · 构建预置历史前端时认钥匙代际（presetGeneration）：当前钥匙 / 退役钥匙签的分得开，哪一代都不是、被改过的拒
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { webBuildManifest } from "@navi/shared/web-build";
import { packWebBundle as releasePack, releasePublicKeyOf, signedWebBundle, verifiedWebBuild, webBundleName } from "../../desktop/shared/web-bundle.mjs";
import { presetGeneration } from "../../desktop/linux/scripts/cloud-workflow.mjs";

const root = mkdtempSync(join(tmpdir(), "navi-hub-release-bundle-"));
process.env.NAVI_DATA_DIR = join(root, "data");
const key = generateKeyPairSync("ed25519");
const pem = key.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const releasePublicKey = key.publicKey.export({ type: "spki", format: "der" }).toString("base64");
process.env.NAVI_HUB_RELEASE_PUBKEY = releasePublicKey;

const { packWebBundle, readWebBundle, verifyRelease, verifyWebBundle } = await import("../src/hub/web-bundle.js");
const { OFFICIAL_RELEASE_PUBLIC_KEY, RETIRED_RELEASE_PUBLIC_KEYS, webBundleUrl, DEFAULT_WEB_DOWNLOAD_BASE } = await import("../src/hub/release-key.js");
const { WebStore } = await import("../src/hub/web-store.js");
const { seedPackagedWebBuilds } = await import("../src/hub/bundled-web.js");

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

try {
  const web = join(root, "web");
  const prefixed = `assets/${"p".repeat(120)}/chunk.js`;
  const paxed = `assets/${"x".repeat(160)}/${"y".repeat(120)}.js`;
  write(join(web, "dist/index.html"), "<!doctype html><title>navi</title>");
  write(join(web, "dist/assets/main-abc.js"), "console.log('navi')");
  write(join(web, "dist", prefixed), "prefix");
  write(join(web, "dist", paxed), "pax");
  write(join(web, "dist/中文.txt"), "多字节路径");
  const manifest = webBuildManifest(join(web, "dist"), { version: "0.4.0", commit: "c".repeat(40) });
  write(join(web, "build-manifest.json"), JSON.stringify(manifest));

  // ── 字节一致 ──────────────────────────────────────────────────────────
  {
    const dist = join(web, "dist");
    assert.ok(releasePack({ dist, manifest }).equals(packWebBundle({ dist, manifest })), "不签名：两边打出来的字节一样");
    const { bundle } = signedWebBundle({ web, version: "0.4.0", privateKeyPem: pem, expectedPublicKey: releasePublicKey });
    const parsed = readWebBundle(bundle);
    assert.ok(parsed.signature, "官方包带签名");
    assert.ok(bundle.equals(packWebBundle({ dist, manifest, signature: parsed.signature! })), "签名：两边打出来的字节一样");
    assert.deepEqual(verifyWebBundle(parsed, { releasePublicKey, allowUnsigned: false }), { signed: true }, "Hub 验签通过");
    assert.ok(parsed.files.has(paxed) && parsed.files.has(prefixed) && parsed.files.has("中文.txt"));
    assert.ok(signedWebBundle({ web, version: "0.4.0", privateKeyPem: pem, expectedPublicKey: releasePublicKey }).bundle.equals(bundle), "重签一字不差");
    console.log("✓ 发布那边打的包和 server 的 packWebBundle 字节一样（不签名、签名，长路径走 prefix、pax）；Hub 验签通过；重签一字不差");
  }

  // ── 拒收的情形 ────────────────────────────────────────────────────────
  {
    const other = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    assert.throws(() => signedWebBundle({ web, version: "0.4.0", privateKeyPem: other, expectedPublicKey: releasePublicKey }), /不是一对/);
    assert.throws(() => signedWebBundle({ web, version: "0.4.1", privateKeyPem: pem, expectedPublicKey: releasePublicKey }), /不是这一版 0\.4\.1/);
    const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    assert.throws(() => releasePublicKeyOf(rsa), /要是 ed25519/);
    write(join(web, "dist/assets/main-abc.js"), "evil()");
    assert.throws(() => verifiedWebBuild(web), /对不上/, "dist 被改过就不签");
    write(join(web, "dist/assets/main-abc.js"), "console.log('navi')");
    write(join(web, "dist/extra.js"), "1");
    assert.throws(() => verifiedWebBuild(web), /对不上/, "多一个文件也不签");
    rmSync(join(web, "dist/extra.js"));
    console.log("✓ 钥匙不是编进 Hub 的那一把、版本号不对、不是 ed25519、dist 被改过或多文件：都不签");
  }

  // ── Linux 服务器版预置的包：Hub 启动时收进产物仓库 ──────────────────────
  {
    const presets = join(root, "app", "web-builds");
    mkdirSync(presets, { recursive: true });
    const { bundle } = signedWebBundle({ web, version: "0.4.0", privateKeyPem: pem, expectedPublicKey: releasePublicKey });
    writeFileSync(join(presets, webBundleName("0.4.0")), bundle);
    const store = new WebStore(join(root, "store"));
    await seedPackagedWebBuilds(store, presets);
    const [build] = store.list();
    assert.equal(build?.webHash, manifest.webHash);
    assert.equal(build?.signed, true, "按官方签名收进来");
    assert.deepEqual(build?.claims.map((claim) => claim.source), ["bundled"]);
    console.log("✓ 预置在 app/web-builds/ 的官方包，Hub 启动时按官方签名收进产物仓库");
  }

  // ── 预置历史前端时的钥匙代际 ──────────────────────────────────────────
  {
    const oldKey = generateKeyPairSync("ed25519");
    const oldPem = oldKey.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    const oldPublic = releasePublicKeyOf(oldPem);
    const stranger = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    const verify = { readWebBundle, verifyRelease, verifyWebBundle, current: releasePublicKey, retired: [oldPublic] };
    const signedBy = (privateKeyPem: string) => signedWebBundle({ web, version: "0.4.0", privateKeyPem, expectedPublicKey: releasePublicKeyOf(privateKeyPem) }).bundle;
    assert.equal(presetGeneration(signedBy(pem), verify).generation, "current");
    const retired = presetGeneration(signedBy(oldPem), verify);
    assert.equal(retired.generation, "retired", "退役钥匙签的认得出来，不当成被改过");
    assert.equal(retired.manifest.version, "0.4.0");
    assert.throws(() => presetGeneration(signedBy(oldPem), { ...verify, retired: [] }), /当前和退役的钥匙都签不出它/, "没登记成退役的旧钥匙：照旧拒");
    assert.throws(() => presetGeneration(signedBy(stranger), verify), /当前和退役的钥匙都签不出它/);
    assert.throws(() => presetGeneration(releasePack({ dist: join(web, "dist"), manifest }), verify), /没有发布签名/);
    assert.throws(() => presetGeneration(signedBy(pem), { ...verify, retired: [releasePublicKey] }), /也写在退役清单里/);
    // 签名对、文件被换过：不管哪一代都拒
    for (const privateKeyPem of [pem, oldPem]) {
      const tar = gunzipSync(signedBy(privateKeyPem));
      const at = tar.indexOf("console.log('navi')");
      assert.ok(at > 0);
      tar.write("console.log('evil')", at);
      const swapped = gzipSync(tar);
      assert.throws(() => presetGeneration(swapped, verify), /文件内容与 manifest 不符/);
    }
    assert.deepEqual(RETIRED_RELEASE_PUBLIC_KEYS.filter((key) => key === OFFICIAL_RELEASE_PUBLIC_KEY), [], "编进 Hub 的公钥不在退役清单里");
    console.log("✓ 预置历史前端：当前钥匙、退役钥匙签的分得开；没登记的钥匙、没签名、文件被换过都拒");
  }

  // ── 名字和公钥的写法 ──────────────────────────────────────────────────
  {
    assert.ok(webBundleUrl(DEFAULT_WEB_DOWNLOAD_BASE, "0.4.0").endsWith(`/v0.4.0/${webBundleName("0.4.0")}`), "Hub 去下载的就是 Release 里放的那个文件");
    assert.equal(releasePublicKeyOf(pem), releasePublicKey);
    assert.match(OFFICIAL_RELEASE_PUBLIC_KEY, /^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/, "编进 Hub 的是 ed25519 公钥的 SPKI DER base64，和发布那边算出来的同一种写法");
    console.log("✓ Hub 的下载地址指向 Release 里那个文件名；公钥写法两边一致");
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
