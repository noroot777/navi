// 合并发布：一个版本一个 Release（tag <tagPrefix><版本>，即 v0.3.6），里面是 Apple 芯片 dmg、Intel dmg、Windows 安装包、
// 两个架构的 Linux 服务器版（各带 .sha256 和 .sig）和前端产物包 navi-web-<版本>.tar.gz（release-assets.mjs）。
// .github/workflows/release.yml 的 publish job（macOS runner：dmg 的 Sparkle 签名和 codesign/hdiutil 核对要在 mac 上做）调：
//
//   locate    每份原包都要在这次运行里存过（构建 job 的恢复产物）：按 NAVI_RELEASE_DIR 分目录写好 request.json，输出产物 id
//   restore   原包解开并核对（大小、sha256、app 内容摘要），再核对各平台装的前端是不是 build-web 那同一份（webHash）
//   publish   ① 没有这一版的 Release 就建草稿（标题、说明是各平台合起来的）
//             ② 每份各自签名、传进草稿、经 API 下回核对（mac、Windows 是各平台 release.mjs --stage；前端产物包和
//                Linux 服务器版的 .sig 在这一步用发布签名私钥签）
//             ③ 都在草稿里了才公开，核对 tag 打在构建提交上
//             ④ mac、Windows 推自己的更新源（两份 Mac appcast、Windows latest.json；release.mjs --finish），一个没推成
//                不挡另一个。Linux 和前端没有更新源，只核对公开后的 Release 上有它们
//
// 不变量：Release 公开之前每个文件都在草稿里核对过；公开之后不撤回、不往里补没核对过的包，哪一步失败都只靠重跑往前补
// （重跑沿用这次运行存下的原包，签名、上传、公开、更新源每一步都认得出做过了）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as mac from "../macos/scripts/cloud-workflow.mjs";
import { parseItems } from "../macos/scripts/appcast.mjs";
import { itemDetails, readConfig as readMacConfig } from "../macos/scripts/release-state.mjs";
import * as win from "../windows/scripts/cloud-workflow.mjs";
import * as linux from "../linux/scripts/cloud-workflow.mjs";
import { readConfig as readWinConfig, tagFor } from "../windows/scripts/release-state.mjs";
import { releaseAssets, releaseTag } from "./release-assets.mjs";
import { GitHub } from "./release-github.mjs";
import { ReleaseStop, publishComplete, tagTarget } from "./release-publish.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** 每份原包：哪个平台、放在哪个目录、产物 id 在 GITHUB_OUTPUT 里叫什么。 */
export const PARTS = [
  { key: "mac_arm64", label: "Apple 芯片", flow: mac, dir: "navi-mac-release-arm64", env: { NAVI_MAC_ARCH: "arm64" } },
  { key: "mac_x64", label: "Intel", flow: mac, dir: "navi-mac-release-x64", env: { NAVI_MAC_ARCH: "x64" } },
  { key: "win", label: "Windows", flow: win, dir: "navi-win-release", env: {} },
  { key: "linux_x64", label: "Linux x64", flow: linux, dir: linux.partDirectory("x64"), env: { NAVI_LINUX_PART: "x64" } },
  { key: "linux_arm64", label: "Linux arm64", flow: linux, dir: linux.partDirectory("arm64"), env: { NAVI_LINUX_PART: "arm64" } },
  { key: "web", label: "前端产物包", flow: linux, dir: linux.partDirectory("web"), env: { NAVI_LINUX_PART: "web" } },
];

/** 发布签名私钥：只交给前端产物包和 Linux 服务器版那几份，mac、Windows 的发布子进程环境里没有它。 */
const WEB_SIGNING_KEY = "NAVI_WEB_RELEASE_SIGNING_KEY";

const partEnv = (part, env) => ({ ...env, ...part.env, NAVI_RELEASE_DIR: join(env.RUNNER_TEMP, part.dir) });
const request = (part, env) => JSON.parse(readFileSync(join(env.RUNNER_TEMP, part.dir, "request.json"), "utf8"));

/** 这一版的 tag 和各文件名；mac 与 Windows 的配置必须指向同一个装包仓库、同一个 tag。 */
export function releasePlan(version, { root = ROOT } = {}) {
  const macConfig = readMacConfig(join(root, "desktop/macos/release.json"));
  const winConfig = readWinConfig(join(root, "desktop/windows/release.json"));
  assert.equal(macConfig.releaseRepo, winConfig.releaseRepo, "mac 与 Windows 的装包仓库不同");
  const tag = releaseTag(version);
  assert.equal(`${macConfig.tagPrefix}${version}`, tag, "mac 的 Release tag 不是 v<版本>");
  assert.equal(tagFor(winConfig, version), tag, "mac 与 Windows 的 Release tag 不同：一个版本只能有一个 Release");
  return { repo: macConfig.releaseRepo, tag, macConfig, assets: releaseAssets(version) };
}

export async function locate({ env = process.env, prepare = (part, partEnv) => part.flow.prepareWorkflow({ env: partEnv }) } = {}) {
  const outputs = [];
  for (const part of PARTS) {
    const scratch = mkdtempSync(join(tmpdir(), "navi-release-locate-"));
    try {
      const output = join(scratch, "output");
      await prepare(part, { ...partEnv(part, env), GITHUB_OUTPUT: output });
      const lines = Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map((line) => line.split("=")));
      if (lines.restore !== "true") throw new Error(`这次运行里没有 ${part.label} 的原包：发布只用构建 job 存下来的那一份，不重新构建。`);
      outputs.push(`${part.key}=${lines.artifact_id}`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${outputs.join("\n")}\n`);
  return outputs;
}

/** 原包解开、核对，回各份装的前端指纹。 */
export function restore({ env = process.env, say = console.log } = {}) {
  const hashes = [];
  for (const part of PARTS) {
    const directory = join(env.RUNNER_TEMP, part.dir);
    if (part.flow === mac) {
      const { app } = mac.restoreBundle(directory, request(part, env));
      hashes.push({ part, webHash: JSON.parse(readFileSync(join(app, "Contents/Resources/app/web/build-manifest.json"), "utf8")).webHash });
    } else {
      hashes.push({ part, webHash: part.flow.verifyBundle(directory, request(part, env)).manifest.webHash });
    }
  }
  assertSameWeb(hashes);
  say(`✓ 各平台装的是同一份前端（${hashes[0].webHash.slice(0, 12)}）`);
  return hashes;
}

/**
 * 官方前端产物包、两个 dmg、Windows 安装包、Linux 服务器版里的前端必须是同一份文件（docs/hub.md 5.1）：同一个版本号
 * 算出不同的指纹，官方桌面版的用户在 Hub 上就会被当成「自己构建、却沿用了官方版本号」。release.yml 里前端只构建
 * 一次（build-web），这里是发布前的最后一道核对，对不上什么都不传。
 */
export function assertSameWeb(hashes) {
  const distinct = new Set(hashes.map((entry) => entry.webHash));
  if (distinct.size !== 1 || !/^[a-f0-9]{64}$/.test([...distinct][0] ?? "")) {
    throw new ReleaseStop(`各平台装的前端不是同一份，什么都没传：\n${hashes.map((entry) => `  ${entry.part.label}：${entry.webHash}`).join("\n")}`);
  }
}

export async function publish({ env = process.env, root = ROOT, github = new GitHub(env.GH_TOKEN), stage, finish, say = console.log } = {}) {
  // 先把发布签名私钥从环境里取走：mac、Windows 的发布会把这份环境交给子进程。
  const signingKey = env[WEB_SIGNING_KEY];
  delete env[WEB_SIGNING_KEY];
  const requests = PARTS.map((part) => request(part, env));
  for (const field of ["version", "source", "runId"]) {
    assert.equal(new Set(requests.map((entry) => entry[field])).size, 1, `各份原包的 ${field} 不一致`);
  }
  const [{ version, source, publish: publishing }] = requests;
  assert.equal(publishing, true, "演练不执行公开发布");
  const plan = releasePlan(version, { root });
  const options = (part, mode) => ({ env, mode, ...(part.flow === linux ? { signingKey } : {}) });
  stage ??= (part) => part.flow.publishBundle(join(env.RUNNER_TEMP, part.dir), request(part, env), options(part, "stage"));
  finish ??= (part) => part.flow.publishBundle(join(env.RUNNER_TEMP, part.dir), request(part, env), options(part, "finish"));

  // ① 草稿
  const target = await tagTarget(github, plan.repo, source, plan.tag);
  let release = await github.findRelease(plan.repo, plan.tag);
  if (!release) {
    say(`▶ 在 ${plan.repo} 建草稿 Release ${plan.tag}（tag 公开时打在构建提交 ${source}）`);
    const notes = await releaseNotes(github, plan.macConfig, version, source, root);
    release = await github.createDraftRelease(plan.repo, { tag: plan.tag, target, name: `Navi ${version}`, body: releaseBody(version, notes, plan) });
  }

  // ② 每份进草稿
  for (const part of PARTS) {
    say(`▶ ${part.label}：签名、传进草稿并核对`);
    await stage(part);
  }

  // ③ 齐了才公开
  release = await publishComplete(github, plan.repo, { tag: plan.tag, target, assets: plan.assets, feed: "更新源", say });
  const tagged = await github.tagCommit(plan.repo, plan.tag);
  if (tagged !== target) {
    throw new ReleaseStop(`Release ${plan.tag} 已经公开，但 tag 指着 ${tagged ?? "（没有）"}，不是构建提交 ${target}：更新源都没有推。请核查，改用新版本发布。`);
  }

  // ④ 各自的更新源：一个没推成不挡另一个，最后一并报
  const failures = [];
  for (const part of PARTS) {
    try {
      say(`▶ ${part.label}：${part.flow === linux ? "核对公开后的 Release 上有它" : "核对公开地址、推更新源"}`);
      await finish(part);
    } catch (error) {
      failures.push(`${part.label}：${error.message}`);
    }
  }
  if (failures.length) throw new ReleaseStop(`Release ${plan.tag} 已经公开（公开不撤回），这几份更新源没推成，重跑会只补它们：\n${failures.join("\n")}`);
  say(`✓ 已发 ${version}：https://github.com/${plan.repo}/releases/tag/${plan.tag}`);
  return release;
}

/** 更新说明：上一版（Apple 芯片 appcast 里不是这一版的最新一条）以来的提交标题，版本号提交不算。 */
async function releaseNotes(github, config, version, source, root) {
  const feed = await github.readFile(config.feedRepo, config.appcastPath, config.feedBranch);
  const since = parseItems(feed?.text ?? "").map(itemDetails).find((item) => item.shortVersion !== version && item.commit)?.commit;
  const known = since && spawnSync("git", ["cat-file", "-e", `${since}^{commit}`], { cwd: root }).status === 0;
  const log = spawnSync("git", ["log", "--no-merges", "--format=%s", ...(known ? [`${since}..${source}`] : ["-15", source])], { cwd: root, encoding: "utf8" });
  const subjects = (log.status === 0 ? log.stdout : "").split("\n").filter((subject) => subject && !/^chore\((release|mac|win)\): 版本号/.test(subject)).slice(0, 30);
  return (subjects.length ? subjects : ["小修小补"]).map((subject) => `- ${subject}`).join("\n");
}

export function releaseBody(version, notes, plan) {
  const [arm, intel, setup, linuxX64, linuxX64Sum, linuxArm64, linuxArm64Sum, web, linuxX64Sig, linuxArm64Sig] = plan.assets;
  return [
    notes,
    "",
    "## 下载",
    "",
    `- **Mac · Apple 芯片（M 系列）**：${arm}`,
    `- **Mac · Intel**：${intel}`,
    `- **Windows（x64）**：${setup}`,
    `- **Linux 服务器版（无界面，多人模式 / Hub 用）**：${linuxX64}、${linuxArm64}（校验文件 ${linuxX64Sum}、${linuxArm64Sum}；${linuxX64Sig}、${linuxArm64Sig} 给 Hub 在网页上更新自己时验签）`,
    `- **前端产物包**：${web}（Hub 按版本自动下载；连不上 GitHub 时手动导入）`,
    "",
    "Mac：打开 dmg，把 Navi 拖进「应用程序」；要求 macOS 14+，两种芯片的包不能混用。第一次打开被系统拦住时的处理见 "
      + `https://github.com/${plan.repo}#下载-mac-版。装着改名前的 Ash.app：装好打开一次 Navi，它会接过 Ash 的设置、数据和登录项。`,
    "",
    "Windows：双击安装包（装在自己的用户目录下，不要管理员）。提示「未知发布者」时点「更多信息」→「仍要运行」。",
    "",
    `Linux 服务器版：解开到 /opt、用 systemd 常驻、经 nginx 对外，步骤见 https://github.com/${plan.repo}/blob/main/docs/hub-deploy.md。`,
    "",
    "已经装了的会自己提示更新。",
  ].join("\n");
}

async function main() {
  const command = process.argv[2];
  if (command === "locate") return locate();
  if (command === "restore") return restore();
  if (command === "publish") return publish();
  throw new Error("需要 locate / restore / publish 子命令");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`✕ ${error.message}`); process.exitCode = 1; });
}
