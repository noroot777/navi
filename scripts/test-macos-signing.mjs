// 系统授权跨版本有效（仅 macOS）：系统按授权那一刻记下的签名要求认 app，新版得满足旧版的那一条。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") {
  console.log("SKIP: macOS code signing");
  process.exit(0);
}
const signer = fileURLToPath(new URL("../desktop/macos/scripts/sign-app.sh", import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), "navi-signing-"));
const run = (command, args) => spawnSync(command, args, { encoding: "utf8" });

function makeApp(name, id, version, sign) {
  const app = join(temporary, `${name}.app`);
  mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
  copyFileSync("/usr/bin/true", join(app, "Contents/MacOS/probe"));
  writeFileSync(join(app, "Contents/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${id}</string>
  <key>CFBundleExecutable</key><string>probe</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>${version}</string>
</dict></plist>`);
  const signed = sign(app);
  assert.equal(signed.status, 0, signed.stderr);
  return app;
}
const stable = (app) => run("bash", [signer, app]);
const plain = (app) => run("codesign", ["--force", "--sign", "-", app]);
/** 系统记下的就是这一条；ad-hoc 默认的那条是推出来的，codesign 在前面加了「# 」。 */
const requirement = (app) => run("codesign", ["-d", "-r-", app]).stdout.trim().replace(/^(# )?designated => /, "");
const satisfies = (app, rule) => run("codesign", ["--verify", `-R=${rule}`, app]).status === 0;

try {
  const id = "dev.navi.tests.signing";
  const before = makeApp("plain-1", id, "1", plain);
  assert.match(requirement(before), /^cdhash /);
  assert.ok(!satisfies(makeApp("plain-2", id, "2", plain), requirement(before)), "control: a default ad-hoc grant dies with the version");

  const first = makeApp("stable-1", id, "1", stable);
  const second = makeApp("stable-2", id, "2", stable);
  assert.equal(requirement(first), `identifier "${id}"`);
  assert.ok(satisfies(second, requirement(first)), "the next version satisfies the requirement recorded for this one");
  assert.ok(!satisfies(makeApp("other", `${id}.other`, "1", stable), requirement(first)), "another bundle id does not");
  console.log("PASS: a grant recorded for one version of the app is honoured for the next");
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
