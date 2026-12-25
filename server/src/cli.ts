// `navi` 命令行入口（dist/cli.js）。Linux 服务器版包里的 bin/navi 就是 exec 它（docs/hub.md 10.1）。
//
//   navi serve        起服务，等同 `node dist/index.js`，外加首次设置要凭设置令牌（server-edition.ts）
//   navi hub <命令>    Hub 的管理命令，直接操作这份数据目录里的库（hub-cli.ts）
//
// 桌面版、源码检出和 scripts/restart.mjs 照旧直接起 dist/index.js，不经过这里。
import { hubCommandNames, runHubCommand } from "./hub-cli.js";
import { markServerEdition } from "./server-edition.js";

const USAGE = `用法：
  navi serve           起 Navi 服务（端口看 PORT，数据目录看 NAVI_DATA_DIR）
  navi hub <命令>      Hub 管理命令${hubCommandNames().length ? `：${hubCommandNames().join("、")}` : "（还没有）"}`;

const [command, ...rest] = process.argv.slice(2);

switch (command) {
  case "serve":
    if (rest.length) fail(`navi serve 不收参数：${rest.join(" ")}`);
    // 跟 `node dist/index.js` 走同一个入口：先拿代码锁，再拿库锁，再加载服务本体（index.ts）。只多一件事：
    // 记下这是 Linux 服务器版，首次设置要凭设置令牌（auth/setup-token.ts）。
    markServerEdition();
    await import("./index.js");
    break;
  case "hub":
    process.exitCode = await runHubCommand(rest);
    break;
  // 启动脚本 bin/navi 自己用的，不列在用法里。
  case "program-trial":
    process.exitCode = await (await import("./hub/program-launch.js")).runProgramTrial(Number(rest[0]));
    break;
  case undefined:
  case "help":
  case "-h":
  case "--help":
    console.log(USAGE);
    break;
  default:
    fail(`不认识的命令：${command}`);
}

function fail(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}
