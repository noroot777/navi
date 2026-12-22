// `npm run release -- 0.3.6`：mac（Apple 芯片、Intel）、Windows 和 Linux 服务器版一起发同一个版本号，同一个 Release（tag v0.3.6）里
// 放三个安装包、两个 Linux 服务器包（各带 .sha256）和一个前端产物包。
// 两边的版本号进同一个提交、推一次，再触发云端工作流 release.yml（流程见 desktop/shared/cloud-release.mjs）。
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { platform as mac } from "./macos/scripts/cloud-release.mjs";
import { releaseCloud } from "./shared/cloud-release.mjs";
import { platform as win } from "./windows/scripts/cloud-release.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const USAGE = "用法：npm run release -- 0.3.6";

export const releaseAll = (version, { cwd = ROOT, ...options } = {}) => releaseCloud([mac, win], version, { cwd, ...options });

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--help") {
    console.log(`${USAGE}\nmac、Windows 和 Linux 服务器版一起发同一个版本号：从干净的 main 把 mac、Windows 两边的版本号改进同一个提交、push，再触发云端工作流 release.yml；\n发完是一个 Release，里面：三个安装包（Apple 芯片 dmg、Intel dmg、Windows 安装包）、Linux 服务器版 navi-<版本>-linux-x64.tar.gz /\n-linux-arm64.tar.gz（各带 .sha256，部署见 docs/hub-deploy.md）、前端产物包 navi-web-<版本>.tar.gz（Hub 用）。`);
  } else if (process.argv.length !== 3) {
    console.error(USAGE);
    process.exitCode = 1;
  } else {
    releaseAll(process.argv[2]).catch((error) => { console.error(`✕ ${error.message}`); process.exitCode = 1; });
  }
}
