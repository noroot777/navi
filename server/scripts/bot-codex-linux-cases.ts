// Linux 上 codex 当 Bot 的那张表（codex-paths.ts `linuxTable`）、它自己的程序、什么时候不让用。由 test-bots.ts 调。
// 写法是在 Ubuntu 24.04 上拿真 codex 0.177.3 试出来的；这里在哪个系统上都能跑，只认盘上的目录，不起沙箱。
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { botAgentRefusal } from "../src/bot/registry.js";
import { withCodexProgram } from "../src/executors/codex-program.js";
import { codexBotPermissions, codexShut } from "../src/executors/write-confine.js";

export function codexLinuxCases(stage: string): void {
  const base = join(realpathSync(stage), "codex-linux");
  const at = (path: string) => join(base, path);
  for (const dir of ["home/bots/b1", "home/bots/b2", "home/.codex", "home/hid", "home/vis/sub", "home/vis/in/kid/deep", "home/vis/in/other", "home/[bv]/src", "home/[bv]/x"]) mkdirSync(at(dir), { recursive: true });
  for (const file of ["home/.gitconfig", "home/vis/a.txt"]) writeFileSync(at(file), "");
  symlinkSync(at("home/hid"), at("home/vis/tohid"));
  symlinkSync(at("home/vis"), at("home/link"));
  /** `vis` / `hid` 都是 home 里的相对路径。整片 home 总是拒读，跟真实名单一个形状。 */
  const plan = (vis: string[], hid: string[] = []) => {
    const confine = {
      writeRoot: at("home/bots/b1"), protectedPaths: vis.map((path) => at(`home/${path}`)), readFiles: [at("home/.gitconfig")],
      hiddenPaths: ["home", "home/bots", "home/.codex", "home/hid", ...hid.map((path) => `home/${path}`)].map(at),
    };
    const { filesystem, workspace_roots } = codexBotPermissions(confine, "linux");
    const pick = (access: string) => Object.keys(filesystem).filter((path) => filesystem[path] === access && path.startsWith(base)).map((path) => path.slice(at("home/").length)).sort();
    return { confine, filesystem, read: pick("read"), none: pick("none"), write: pick("write"), roots: Object.keys(workspace_roots ?? {}).map((path) => path.slice(at("home/").length)).sort() };
  };

  const plain = plan(["vis"]);
  assert.equal("/" in plain.filesystem, false, "根写了 read，里面的开口就挂不回来");
  assert.deepEqual([plain.read, plain.none, plain.write], [[".gitconfig", "vis"], [], ["bots/b1"]], "用户数据区不进沙箱，也就不用拒：套着写的 none 会让命令一条都起不了");
  assert.equal(Object.keys(plain.filesystem).some((path) => path === "/proc" || path === "/dev"), false, "这两处 codex 自己挂");

  const nested = plan(["vis"], ["vis/in", "vis/in/other"]);
  assert.deepEqual([nested.read, nested.none], [[".gitconfig", "vis"], ["vis/in"]], "开口里整片藏着的盖一层，不套第二层");

  const sandwich = plan(["vis", "vis/in/kid"], ["vis/in", "vis/in/kid/deep"]);
  assert.deepEqual([sandwich.read, sandwich.none], [[".gitconfig", "vis/a.txt", "vis/in/kid", "vis/sub"], ["vis/in/kid/deep"]],
    "盖住的里面挂不回开口：外面那层改成一项项开，藏着的和指到藏着的地方去的软链接都不列");

  const odd = plan(["[bv]"], ["[bv]/x"]);
  assert.deepEqual([odd.read, odd.none, odd.roots], [[".gitconfig"], [], ["[bv]/src"]], "名字带通配字符的不写进 none，放行走工作区根目录那张表");

  const alias = plan(["link"], ["vis/in"]);
  assert.deepEqual([alias.read, alias.none], [[".gitconfig", "link", "vis"], ["link/in", "vis/in"]], "经软链接登记的，两种写法都要盖，不然从另一条路读得到");

  for (let i = 0; i < 1500; i++) writeFileSync(at(`home/vis/sub/${i}`), "");
  mkdirSync(at("home/vis/sub/[sec]"));
  const crowded = plan(["vis/sub", "vis/in"], ["vis/sub/[sec]"]);
  assert.deepEqual(crowded.read, [".gitconfig", "vis/in"], "列不下的不开，别的照开");
  assert.deepEqual(codexShut(crowded.confine, "linux").map(({ path }) => path), [at("home/vis/sub")], "并且说得出是哪个项目");
  assert.deepEqual([codexShut(crowded.confine, "darwin"), codexShut(plain.confine, "linux")], [[], []]);

  // codex 自己的程序：问它在哪，整个安装目录放进来。
  mkdirSync(at("home/cx/bin"), { recursive: true });
  writeFileSync(at("home/cx/codex-package.json"), "{}");
  const cli = (name: string, body: string) => { const file = at(`cli/${name}`); mkdirSync(at("cli"), { recursive: true }); writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); return file; };
  const before = process.env.NAVI_TEST_AGENT_BIN;
  process.env.NAVI_TEST_AGENT_BIN = at("cli");
  try {
    const ask = (bin: string) => ({ bin, cwd: base, env: {} });
    const good = cli("good", `echo '${at("home/cx/bin/codex")}'`);
    const broken = cli("broken", "echo 'bwrap: No permissions' >&2; exit 1");
    assert.deepEqual(withCodexProgram(plain.confine, ask(good), true, "linux").readFiles, [at("home/.gitconfig"), at("home/cx")]);
    assert.throws(() => withCodexProgram(plain.confine, ask(broken), true, "linux"), /不能当 Bot.*bwrap: No permissions/, "沙箱起不来就不跑，说清原因");
    assert.equal(withCodexProgram(plain.confine, ask(broken), false, "linux"), plain.confine, "不用工具的调用照旧跑");
    assert.equal(withCodexProgram(plain.confine, ask(broken), true, "darwin"), plain.confine, "macOS 不问");
  } finally {
    if (before === undefined) delete process.env.NAVI_TEST_AGENT_BIN; else process.env.NAVI_TEST_AGENT_BIN = before;
  }

  assert.equal(botAgentRefusal("codex", "linux", false), null);
  assert.match(botAgentRefusal("codex", "linux", true) ?? "", /root/, "root 改得动内核参数，沙箱关不住");
  assert.equal(botAgentRefusal("codex", "darwin", true), null);
  assert.equal(botAgentRefusal("claude", "linux", true), null);
}
