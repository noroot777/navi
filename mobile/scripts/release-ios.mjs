#!/usr/bin/env node
// 打出 iOS 正式包并传到 App Store Connect（TestFlight 从那里装）。用法见 mobile/RELEASE.md。
//
//   npm run release                 打包并上传
//   npm run release -- --no-upload  打包签名，ipa 留在本机
//   npm run release -- --unsigned   只确认能打出正式包：不要账号、不签名、不上传
//
// 团队和密钥从 ~/.config/navi/ios-release.json 读，不进仓库。
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MOBILE = fileURLToPath(new URL("..", import.meta.url));
export const CONFIG_PATH = join(homedir(), ".config/navi/ios-release.json");

/** 每次上传的构建号必须比上一次大：用 UTC 时间，到分钟。 */
export const buildNumber = (now = new Date()) => now.toISOString().slice(0, 16).replace(/\D/g, "");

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

export const archiveArgs = (archive, release) => [
  "archive", "-workspace", "Navi.xcworkspace", "-scheme", "Navi", "-configuration", "Release",
  "-destination", "generic/platform=iOS", "-archivePath", archive,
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

function run(title, command, args, { cwd = MOBILE, env = {}, log } = {}) {
  console.log(`· ${title}`);
  const out = log ? openSync(log, "a") : "inherit";
  const { status, error } = spawnSync(command, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", out, out] });
  if (log) closeSync(out);
  if (status === 0) return;
  const lines = log ? [...new Set(readFileSync(log, "utf8").split("\n").filter((line) => /\berror:/i.test(line)))].slice(-8) : [];
  throw new Error([`${title}没成${error ? `：${error.message}` : ""}`, ...lines, ...(log ? [`全部输出：${log}`] : [])].join("\n"));
}

function main() {
  const flags = new Set(process.argv.slice(2));
  const unknown = [...flags].filter((flag) => !["--unsigned", "--no-upload"].includes(flag));
  if (unknown.length) throw new Error(`不认识的参数：${unknown.join(" ")}`);
  const unsigned = flags.has("--unsigned");
  const upload = !unsigned && !flags.has("--no-upload");
  if (process.platform !== "darwin") throw new Error("只能在装了 Xcode 的 Mac 上打包");
  if (!existsSync(join(MOBILE, "node_modules"))) throw new Error("先在 mobile/ 里跑一次 npm install");
  if (!unsigned && !existsSync(CONFIG_PATH)) throw new Error(`还没有 ${CONFIG_PATH}，照 mobile/RELEASE.md 建一份`);
  const release = unsigned ? null : readRelease(readFileSync(CONFIG_PATH, "utf8"));
  if (release) {
    const dirty = spawnSync("git", ["status", "--porcelain", "--", ".", "../shared"], { cwd: MOBILE, encoding: "utf8" }).stdout.trim();
    if (dirty) throw new Error(`还有没提交的改动，传上去的包就对不上任何一次提交：\n${dirty}`);
  }

  const { version } = JSON.parse(readFileSync(join(MOBILE, "app.json"), "utf8")).expo;
  const build = buildNumber();
  const dir = join(homedir(), "Library/Caches/navi-ios-release", `${version}-${build}`);
  mkdirSync(dir, { recursive: true });
  const archive = join(dir, "Navi.xcarchive");
  const log = join(dir, "build.log");
  console.log(`Navi ${version}（${build}）`);
  run("查类型", "npx", ["tsc", "-p", "tsconfig.json", "--noEmit"]);
  run("生成原生工程", "npx", ["expo", "prebuild", "--platform", "ios", "--clean"], {
    env: { CI: "1", NAVI_IOS_BUILD: build, ...(release ? { NAVI_IOS_TEAM: release.teamId } : null) }, log,
  });
  run("编译打包（几分钟）", "xcodebuild", archiveArgs(archive, release), { cwd: join(MOBILE, "ios"), log });
  if (unsigned) return console.log(`打得出来，没签名：${archive}`);
  const options = join(dir, "export.plist");
  writeFileSync(options, exportOptions(release.teamId, upload));
  run(upload ? "上传" : "导出", "xcodebuild", exportArgs(archive, dir, options, release), { log });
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
