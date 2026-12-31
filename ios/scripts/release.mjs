#!/usr/bin/env node
// 打出 iOS 正式包并传到 App Store Connect（TestFlight 从那里装）。用法见 ios/RELEASE.md。
//
//   npm run release:ios                 打包并上传
//   npm run release:ios -- --no-upload  打包签名，ipa 留在本机
//   npm run release:ios -- --unsigned   只确认能打出正式包：不要账号、不签名、不上传
//
// 团队和密钥从 ~/.config/navi/ios-release.json 读，不进仓库。
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const IOS = fileURLToPath(new URL("..", import.meta.url));
export const CONFIG_PATH = join(homedir(), ".config/navi/ios-release.json");

/** 每次上传的构建号必须比上一次大：用 UTC 时间，到秒。 */
export const buildNumber = (now = new Date()) => now.toISOString().slice(0, 19).replace(/\D/g, "");

/** 读出来的配置对不对，缺什么说什么。`key` 为 null = 用 Xcode 里登录着的账号。 */
export function readRelease(text, exists = existsSync) {
  const config = JSON.parse(text);
  if (!/^[A-Z0-9]{10}$/.test(config.teamId ?? "")) throw new Error("teamId 要填开发者团队的编号（10 位字母数字）");
  const given = ["keyId", "issuerId", "keyPath"].filter((name) => config[name]);
  if (!given.length) return { teamId: config.teamId, key: null };
  if (given.length < 3) throw new Error("App Store Connect 的密钥要 keyId、issuerId、keyPath 三样一起填，或者一样都不填");
  const path = config.keyPath.replace(/^~(?=\/)/, homedir());
  if (!exists(path)) throw new Error(`没有这个密钥文件：${path}`);
  return { teamId: config.teamId, key: { id: config.keyId, issuer: config.issuerId, path } };
}

const signIn = (key) => [
  "-allowProvisioningUpdates",
  ...(key ? ["-authenticationKeyPath", key.path, "-authenticationKeyID", key.id, "-authenticationKeyIssuerID", key.issuer] : []),
];

export const archiveArgs = (archive, build, release) => [
  "archive", "-project", "Navi.xcodeproj", "-scheme", "Navi", "-configuration", "Release",
  "-destination", "generic/platform=iOS", "-archivePath", archive, `CURRENT_PROJECT_VERSION=${build}`,
  ...(release ? [...signIn(release.key), `DEVELOPMENT_TEAM=${release.teamId}`, "CODE_SIGN_STYLE=Automatic"] : ["CODE_SIGNING_ALLOWED=NO"]),
];

export const exportArgs = (archive, out, options, release) => [
  "-exportArchive", "-archivePath", archive, "-exportPath", out, "-exportOptionsPlist", options, ...signIn(release.key),
];

export const exportOptions = (teamId, upload) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>${upload ? "upload" : "export"}</string>
  <key>teamID</key><string>${teamId}</string>
  <key>signingStyle</key><string>automatic</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
</dict></plist>
`;

/** 版本号写在工程里；调试和正式两份配置得是同一个。 */
export function marketingVersion(project) {
  const found = [...new Set([...project.matchAll(/MARKETING_VERSION = ([^;]+);/g)].map((match) => match[1]))];
  if (found.length !== 1) throw new Error(`工程里的版本号要有且只有一个，现在是：${found.join("、") || "没有"}`);
  return found[0];
}

/** 签进包里的能力（codesign 打出来的 plist）里有没有推送。少了它，装上以后拿不到令牌，通知一条都收不到。 */
export const canPush = (entitlements) => /<key>aps-environment<\/key>\s*<string>(development|production)<\/string>/.test(entitlements);

const keychains = (entitlements) =>
  [...(entitlements.match(/<key>keychain-access-groups<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1] ?? "").matchAll(/<string>([^<]+)<\/string>/g)].map((match) => match[1]);
/** 应用和通知扩展签在同一格钥匙串上没有。对不上的话，扩展拿不到私钥，每条通知都只剩那句不含内容的话。 */
export const canOpenSealed = (app, extension) => keychains(extension).some((group) => group.endsWith("dev.navi.mobile.push") && keychains(app).includes(group));

function xcodebuild(title, args, log) {
  console.log(`· ${title}`);
  const out = openSync(log, "a");
  const { status, error } = spawnSync("xcodebuild", args, { cwd: IOS, stdio: ["ignore", out, out] });
  closeSync(out);
  if (status === 0) return;
  const lines = [...new Set(readFileSync(log, "utf8").split("\n").filter((line) => /\berror:/i.test(line)))].slice(-8);
  throw new Error([`${title}没成${error ? `：${error.message}` : ""}`, ...lines, `全部输出：${log}`].join("\n"));
}

function main() {
  const flags = new Set(process.argv.slice(2));
  const unknown = [...flags].filter((flag) => !["--unsigned", "--no-upload"].includes(flag));
  if (unknown.length) throw new Error(`不认识的参数：${unknown.join(" ")}`);
  const unsigned = flags.has("--unsigned");
  const upload = !unsigned && !flags.has("--no-upload");
  if (process.platform !== "darwin") throw new Error("只能在装了 Xcode 的 Mac 上打包");
  if (!unsigned && !existsSync(CONFIG_PATH)) throw new Error(`还没有 ${CONFIG_PATH}，照 ios/RELEASE.md 建一份`);
  const release = unsigned ? null : readRelease(readFileSync(CONFIG_PATH, "utf8"));
  if (release) {
    const dirty = spawnSync("git", ["status", "--porcelain", "--", "."], { cwd: IOS, encoding: "utf8" }).stdout.trim();
    if (dirty) throw new Error(`还有没提交的改动，传上去的包就对不上任何一次提交：\n${dirty}`);
  }

  const version = marketingVersion(readFileSync(join(IOS, "Navi.xcodeproj/project.pbxproj"), "utf8"));
  const build = buildNumber();
  const dir = join(homedir(), "Library/Caches/navi-ios-release", `${version}-${build}`);
  mkdirSync(join(dir, ".."), { recursive: true });
  // 同一秒里起了两次的话，后一次在这里就停，不去写前一次的目录。
  mkdirSync(dir);
  const archive = join(dir, "Navi.xcarchive");
  const log = join(dir, "build.log");
  console.log(`Navi ${version}（${build}）`);
  xcodebuild("编译打包", archiveArgs(archive, build, release), log);
  const app = join(archive, "Products/Applications/Navi.app");
  const extension = join(app, "PlugIns/NaviPush.appex");
  if (!existsSync(extension)) throw new Error("打出来的包里没有通知扩展（NaviPush），传上去的话通知都看不到内容");
  if (unsigned) return console.log(`打得出来，没签名：${archive}`);
  const [signed, signedExtension] = [app, extension].map((path) => spawnSync("codesign", ["-d", "--entitlements", "-", "--xml", path], { encoding: "utf8" }).stdout ?? "");
  if (!canPush(signed)) throw new Error("打出来的包没带推送能力，传上去会收不到通知。看看 ios/Navi.entitlements，和开发者网站上 dev.navi.mobile 勾没勾 Push Notifications");
  if (!canOpenSealed(signed, signedExtension)) throw new Error("应用和通知扩展没签在同一格钥匙串上，传上去的话通知都看不到内容。看看 ios/Navi.entitlements 和 ios/NaviPush.entitlements");
  const options = join(dir, "export.plist");
  writeFileSync(options, exportOptions(release.teamId, upload));
  xcodebuild(upload ? "上传" : "导出", exportArgs(archive, dir, options, release), log);
  console.log(upload ? "传上去了。App Store Connect 处理完（一般十几分钟）就能在 TestFlight 里装。" : `在这里：${dir}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
