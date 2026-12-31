// iOS 发布脚本里能不碰 Xcode 就查的部分。跑：node ios/scripts/test-release.mjs
// 钉住：缺哪样配置说哪样；没签名的那一种不带任何账号；带密钥时打包和上传用的是同一把；上传才是 upload；构建号只增不减；
// 工程里只有一个版本号，不带任何人的团队；两份配置都带着推送能力，签出来没有就不往外传；
// 应用和通知扩展共用一格钥匙串，签得对不上也不往外传。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { archiveArgs, buildNumber, canOpenSealed, canPush, exportArgs, exportOptions, marketingVersion, readRelease } from "./release.mjs";

const team = { teamId: "ABCDE12345" };
const key = { keyId: "K1", issuerId: "I1", keyPath: "~/.config/navi/k.p8" };
const read = (config, exists = true) => readRelease(JSON.stringify(config), () => exists);

assert.deepEqual(read(team), { teamId: "ABCDE12345", key: null }, "只填团队：用 Xcode 里登录着的账号");
assert.deepEqual(read({ ...team, ...key }).key, { id: "K1", issuer: "I1", path: `${homedir()}/.config/navi/k.p8` });
assert.throws(() => read({}), /teamId/);
assert.throws(() => read({ teamId: "XXXX" }), /teamId/);
assert.throws(() => read({ ...team, keyId: "K1" }), /三样一起填/);
assert.throws(() => read({ ...team, ...key }, false), /没有这个密钥文件/);

const unsigned = archiveArgs("/a", "7", null);
assert.ok(unsigned.includes("CODE_SIGNING_ALLOWED=NO") && unsigned.includes("CURRENT_PROJECT_VERSION=7"));
assert.ok(!unsigned.some((arg) => /authentication|DEVELOPMENT_TEAM|allowProvisioning/.test(arg)));
const release = read({ ...team, ...key });
for (const args of [archiveArgs("/a", "7", release), exportArgs("/a", "/o", "/p", release)]) {
  assert.equal(args[args.indexOf("-authenticationKeyID") + 1], "K1");
  assert.ok(args.includes("-allowProvisioningUpdates"));
}
assert.ok(!archiveArgs("/a", "7", read(team)).includes("-authenticationKeyPath"));
assert.match(exportOptions("ABCDE12345", true), /<key>destination<\/key><string>upload<\/string>[\s\S]*ABCDE12345/);
assert.match(exportOptions("ABCDE12345", false), /<key>destination<\/key><string>export<\/string>/);

const at = (iso) => buildNumber(new Date(iso));
assert.equal(at("2026-12-30T13:05:59Z"), "20261230130559");
assert.ok(Number(at("2027-01-01T00:00:00Z")) > Number(at("2026-12-31T23:59:59Z")));
assert.ok(Number(at("2026-12-30T13:05:59Z")) > Number(at("2026-12-30T13:05:58Z")), "同一分钟里传两次也分得开");

const project = readFileSync(new URL("../Navi.xcodeproj/project.pbxproj", import.meta.url), "utf8");
assert.match(marketingVersion(project), /^\d+\.\d+\.\d+$/);
assert.throws(() => marketingVersion("MARKETING_VERSION = 1.0.0;\nMARKETING_VERSION = 1.0.1;"), /1\.0\.0、1\.0\.1/);
assert.match(project, /PRODUCT_BUNDLE_IDENTIFIER = dev\.navi\.mobile;/);
assert.doesNotMatch(project, /DEVELOPMENT_TEAM/, "团队只在发布时给，不进仓库");
const count = (pattern) => project.match(pattern)?.length ?? 0;
assert.equal(count(/CODE_SIGN_ENTITLEMENTS = Navi\.entitlements;/g), 2, "调试和正式都带着推送能力");
assert.equal(count(/CODE_SIGN_ENTITLEMENTS = NaviPush\.entitlements;/g), 2, "通知扩展也是两份都带着");
const entitlements = readFileSync(new URL("../Navi.entitlements", import.meta.url), "utf8");
assert.match(entitlements, /<string>development<\/string>/, "写成 production 的话，Release 没法直接装到手机上");
assert.ok(canPush(entitlements) && canPush("<dict><key>aps-environment</key><string>production</string></dict>"));
assert.ok(!canPush("") && !canPush("<dict><key>application-identifier</key><string>production</string></dict>"));

// codesign 打出来的：`$(AppIdentifierPrefix)` 已经换成团队编号。
const signedAs = (path, team) => readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("$(AppIdentifierPrefix)", `${team}.`);
const extension = signedAs("../NaviPush.entitlements", "ABCDE12345");
assert.ok(canOpenSealed(signedAs("../Navi.entitlements", "ABCDE12345"), extension));
assert.ok(!canOpenSealed(signedAs("../Navi.entitlements", "OTHER12345"), extension) && !canOpenSealed("", extension) && !canOpenSealed(extension, ""));

console.log("PASS iOS release: config errors name what is missing, unsigned builds carry no account, archive and upload share one key, build numbers only grow, every build carries push, and the app and its notification extension share one keychain group");
