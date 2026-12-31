// 手机端 iOS 应用的规则（ios/Core）：连接、换电脑、状态怎么说、会话怎么拆。跑：node ios/scripts/test-core.mjs
// 不起模拟器，在 Mac 上直接编译跑；没有 Swift 的系统上跳过。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { upToDate as iconsUpToDate } from "./avatar-icons.mjs";
import { upToDate as facesUpToDate } from "./bot-faces.mjs";
import { upToDate } from "./presets.mjs";
import { samples } from "./samples.mjs";

assert.ok(await upToDate(), "shared/src/cli-presets.ts 改过了，重新生成一份：node ios/scripts/presets.mjs");
assert.ok(await iconsUpToDate(), "项目头像能选的图标改过了，重新生成一份：node ios/scripts/avatar-icons.mjs");
assert.ok(await facesUpToDate(), "Bot 头像的底稿改过了，重新生成一份：node ios/scripts/bot-faces.mjs");
const cases = await samples();

if (process.platform !== "darwin" || spawnSync("xcrun", ["--find", "swift"]).status !== 0) {
  console.log("SKIP ios core: 这台机器上没有 Swift");
  process.exit(0);
}

const temp = mkdtempSync(join(tmpdir(), "navi-ios-core-"));
try {
  const file = join(temp, "samples.json");
  writeFileSync(file, JSON.stringify(cases));
  // 编译产物放仓库外面：留在工作区里会挡住验收。
  const { status } = spawnSync("xcrun", [
    "swift", "test", "--package-path", fileURLToPath(new URL("..", import.meta.url)),
    "--scratch-path", join(homedir(), "Library/Caches/navi-ios-core"), ...process.argv.slice(2),
  ], { stdio: "inherit", env: { ...process.env, NAVI_SAMPLES: file, TZ: "Asia/Shanghai" } });
  process.exitCode = status ?? 1;
} finally {
  rmSync(temp, { recursive: true, force: true });
}
if (!process.exitCode) console.log(`PASS ios core: 对照了 ${cases.status.length} 种任务状态、${cases.transcripts.length + cases.process.length} 份会话、${cases.efforts.length} 组智能水平`);
