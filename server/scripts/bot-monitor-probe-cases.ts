// test-bot-monitor.ts 里「这台 Windows 套不套得上」的判断（executors/command-confine-win.ts）：一时没起来的说得出原因、隔一阵
// 再试，一次比一次隔得久；确定不支持的、确定能用的只看一次。还有起它的那条命令行带着停服务时认人的记号。PowerShell 换成一个
// 假的，所以在 macOS、Linux 上跑。
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export async function runProbeCases(): Promise<void> {
  const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const log = join(process.env.SystemRoot!, "runs");
  mkdirSync(dirname(powershell), { recursive: true });
  /** 下一次起它时怎么反应。 */
  const answers = (body: string) => writeFileSync(powershell, `#!/bin/sh\n[ "$1" = -NoLogo ] || exit 9\necho run >>'${log}'\n${body}\n`, { mode: 0o755 });
  const runs = () => readFileSync(log, "utf8").split("\n").length - 1;
  const { DATA_DIR } = await import("../src/paths.js");
  const left = join(DATA_DIR, "sandbox-left.txt");
  const every = globalThis.setInterval;
  let look = () => {};
  const now = Date.now;
  let ahead = 0;
  Date.now = () => now() + ahead;
  const later = (minutes: number) => { ahead += minutes * 60_000 + 1_000; };
  try {
    globalThis.setInterval = ((run: () => void) => { look = run; return { unref() { return this; } }; }) as never;
    const { securityEnvironmentLaunch, securityEnvironmentProblem } = await import("../src/executors/command-confine-win.js");
    answers("echo 'Add-Type : out of memory' >&2; exit 1");
    const first = securityEnvironmentProblem()!;
    assert.ok(first.includes("out of memory") && !first.includes("24H2"), first);
    assert.equal(securityEnvironmentProblem(), first);
    assert.equal(runs(), 1, "刚试过，不接着试");
    later(1);
    assert.ok(securityEnvironmentProblem());
    assert.equal(runs(), 2, "过一分钟再试");
    later(1);
    assert.ok(securityEnvironmentProblem());
    assert.equal(runs(), 2, "第二次隔两分钟");
    later(1);
    answers("echo open-here; kill -9 $$");
    assert.ok(securityEnvironmentProblem(), "试到一半被杀的不算能用");
    assert.equal(runs(), 3);
    later(4);
    answers("echo open-here; echo all-tried; echo 'sandbox.x not removed' >'" + left + "'");
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (line: string) => warned.push(line);
    assert.equal(securityEnvironmentProblem(), null, "好了就能用");
    assert.ok(warned.some((line) => line.includes("sandbox.x")), "没收掉的说得出来");
    assert.equal(existsSync(left), false, "说过就不再说");

    // 试跑早就过了才写来的，也有人看；挪走之后读不了的，下一趟接着读，这中间又写来的也不丢。
    writeFileSync(`${left}.reading`, "sandbox.stuck\n", { mode: 0o000 });
    writeFileSync(left, "sandbox.late\n");
    look();
    assert.equal(warned.length, 1);
    chmodSync(`${left}.reading`, 0o600);
    look();
    look();
    look();
    assert.deepEqual(warned.slice(1).map((line) => /sandbox\.\w+/.exec(line)![0]), ["sandbox.stuck", "sandbox.late"]);
    console.warn = warn;
    later(24 * 60);
    answers("exit 1");
    assert.equal(securityEnvironmentProblem(), null);
    assert.equal(runs(), 4, "能用的只看一次");

    for (const [label, reply, said] of [["old", "exit 78", "24H2"], ["leaky", "echo open-here; echo shut-here; echo all-tried", "没拦住"]] as const) {
      const fresh = await import(`../src/executors/command-confine-win.js?${label}`) as typeof import("../src/executors/command-confine-win.js");
      answers(reply);
      const before = runs();
      assert.ok(fresh.securityEnvironmentProblem()?.includes(said), label);
      later(24 * 60);
      assert.ok(fresh.securityEnvironmentProblem()?.includes(said), label);
      assert.equal(runs(), before + 1, `${label}：定论不用再试`);
    }

    // 停服务时按命令行里的记号绕开它（真停一次的在 bot-monitor-win-restart-cases.ts）。上面那个假的只认得原样的参数，记号不能混进去。
    const { agentWrapPids } = await import("../../scripts/platform.mjs");
    const { commandAsks } = await import("../src/executors/command-confine-win-policy.js");
    const users = commandAsks("")[0]!.replace(/\\/g, "/");
    const disk = { real: { [users]: users }, kind: { [users]: "dir" as const }, alsoHidden: [], shut: [], edge: {}, inside: [], links: {}, stuck: [] };
    const relay = securityEnvironmentLaunch("echo x", { writeRoot: DATA_DIR, protectedPaths: [], readFiles: [], hiddenPaths: [], disk }, join(DATA_DIR, "monitor-x.log"));
    assert.deepEqual(agentWrapPids([{ pid: 7, command: [relay.file, ...relay.args].join(" ") }]), [7]);
  } finally {
    Date.now = now;
    globalThis.setInterval = every;
  }
}
