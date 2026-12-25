// `navi hub …` 这组管理命令（docs/hub.md 10.3、10.5、10.6）：init、invite、reset-admin、users、
// bindings、unbind、import-web、fetch-web。它们直接读写这份数据目录里的库，服务跑着也能执行。
// 账号层那几条在 hub/cli-commands.ts，产物仓库那几条在 hub/cli-web-commands.ts。

type HubCommand = {
  /** 一行说明，进 `navi hub help`。 */
  summary: string;
  /** 返回进程退出码。 */
  run(args: string[]): Promise<number>;
};

// 命令本体用到时才加载：`navi help` 不该去开库。
const lazy = (name: keyof typeof import("./hub/cli-commands.js")) =>
  async (args: string[]) => (await import("./hub/cli-commands.js"))[name](args);
const lazyWeb = (name: keyof typeof import("./hub/cli-web-commands.js")) =>
  async (args: string[]) => (await import("./hub/cli-web-commands.js"))[name](args);

// Map 而不是普通对象：命令名来自命令行，`toString`、`__proto__` 这类原型上的键不能被当成命令。
const HUB_COMMANDS = new Map<string, HubCommand>([
  ["init", { summary: "首次设置：定成 Hub（或 --workplace server）、建管理员、打印领取链接", run: lazy("init") }],
  ["invite", { summary: "<名字>  给某人发新的领取链接，他的旧密钥作废", run: lazy("invite") }],
  ["reset-admin", { summary: "[名字]  给管理员发新的领取链接（网页进不去时的逃生口）", run: lazy("resetAdmin") }],
  ["users", { summary: "列出账号与状态", run: lazy("users") }],
  ["bindings", { summary: "列出 账号 ↔ 本机（编号、机器名、上次在线、指纹）", run: lazy("bindings") }],
  ["unbind", { summary: "<账号|机器编号|指纹>  解除一台本机的绑定，在线的隧道当场断开", run: lazy("unbind") }],
  ["import-web", { summary: "<包> [--allow-unsigned]  导入一份前端产物（自己构建的要加 --allow-unsigned）", run: lazyWeb("importWeb") }],
  ["fetch-web", { summary: "<x.y.z> [--from <地址>]  预先从发布地址拉取官方前端", run: lazyWeb("fetchWeb") }],
  ["list-web", { summary: "列出产物仓库里的前端和来源", run: lazyWeb("listWeb") }],
  ["set", { summary: "web-download-base <地址|default>  官方前端改从镜像下载；preview-url <https://preview.域名|off>  预览用的域名", run: lazyWeb("set") }],
]);

export const hubCommandNames = (): string[] => [...HUB_COMMANDS.keys()];

function usage(): string {
  const names = hubCommandNames();
  if (!names.length) return "navi hub：这一版还没有管理命令";
  return ["用法：navi hub <命令>", ...names.map((name) => `  ${name.padEnd(14)}${HUB_COMMANDS.get(name)!.summary}`)].join("\n");
}

export async function runHubCommand(args: string[]): Promise<number> {
  const [name, ...rest] = args;
  if (name === undefined || name === "help" || name === "-h" || name === "--help") {
    console.log(usage());
    return 0;
  }
  const command = HUB_COMMANDS.get(name);
  if (!command) {
    console.error(`navi hub 不认识的命令：${name}\n\n${usage()}`);
    return 2;
  }
  if (name === "init") return command.run(rest);
  const { withDbInUse } = await import("./hub/program-launch.js");
  return withDbInUse(() => command.run(rest));
}
