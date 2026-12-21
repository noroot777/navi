// `navi hub …` 这组管理命令（docs/hub.md 10.3、10.5、10.6）：init、invite、reset-admin、users、
// bindings、unbind、import-web、fetch-web。它们直接读写这份数据目录里的库，服务跑着也能执行。
// 命令本身由账号层、转发与产物仓库那两条任务往 HUB_COMMANDS 里登记（第 14 节第 4、5 条）。

type HubCommand = {
  /** 一行说明，进 `navi hub help`。 */
  summary: string;
  /** 返回进程退出码。 */
  run(args: string[]): Promise<number>;
};

// Map 而不是普通对象：命令名来自命令行，`toString`、`__proto__` 这类原型上的键不能被当成命令。
const HUB_COMMANDS = new Map<string, HubCommand>();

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
  return command.run(rest);
}
