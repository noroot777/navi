// Linux 上 codex 当 Bot 的那张表（codex-paths.ts `linuxTable`）、它自己的程序、什么时候不让用。由 bot-confine-cases.ts 调。
// 写法是在 Ubuntu 24.04 上拿真 codex 0.177.3 试出来的；这里在哪个系统上都能跑，只认盘上的目录，不起沙箱。
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { unreadableLines } from "../src/bot/confine.js";
import { botStanding } from "../src/bot/context-view.js";
import { botAgentRefusal, type BotRow } from "../src/bot/registry.js";
import { withCodexProgram } from "../src/executors/codex-program.js";
import { codexConfinedExecArgs, codexThreadSandbox, planCodex, type WriteConfinement } from "../src/executors/write-confine.js";
import { plannedHere, surveyedHere } from "./surveyed-here.js";

export async function codexLinuxCases(stage: string): Promise<void> {
  const base = join(realpathSync(stage), "codex-linux");
  const at = (path: string) => join(base, path);
  for (const dir of ["home/bots/b1", "home/bots/b2", "home/.codex", "home/hid", "home/vis/sub", "home/vis/in/kid/deep", "home/vis/in/other", "home/[bv]/src", "home/[bv]/x"]) mkdirSync(at(dir), { recursive: true });
  for (const file of ["home/.gitconfig", "home/vis/a.txt"]) writeFileSync(at(file), "");
  symlinkSync(at("home/hid"), at("home/vis/tohid"));
  symlinkSync(at("home/vis"), at("home/link"));
  symlinkSync(at("home/bots"), at("home/linkbots"));
  /** `vis` / `hid` 都是 home 里的相对路径。整片 home 总是拒读，跟真实名单一个形状。 */
  const plan = (vis: string[], hid: string[] = [], root = "home/bots/b1") => {
    const confine = plannedHere(surveyedHere({
      writeRoot: at(root), protectedPaths: vis.map((path) => at(`home/${path}`)), readFiles: [at("home/.gitconfig")],
      hiddenPaths: ["home", "home/bots", "home/.codex", "home/hid", ...hid.map((path) => `home/${path}`)].map(at),
    }), "linux");
    const { filesystem, workspace_roots } = confine.codex.permissions;
    const pick = (access: string) => Object.keys(filesystem).filter((path) => filesystem[path] === access && path.startsWith(base)).map((path) => path.slice(at("home/").length)).sort();
    return { confine, filesystem, read: pick("read"), none: pick("none"), write: pick("write"), roots: Object.keys(workspace_roots ?? {}).map((path) => path.slice(at("home/").length)).sort() };
  };

  const shutIn = ({ confine }: { confine: ReturnType<typeof plannedHere> }) => confine.codex.skipped.filter(({ path }) => path.startsWith(base)).map(({ path }) => path.slice(at("home/").length)).sort();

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

  symlinkSync(at("home/[bv]"), at("home/vis/in/away"));
  const tucked = plan(["vis", "vis/in/away"], ["vis/in"]);
  assert.deepEqual([tucked.read, tucked.none, tucked.roots], [[".gitconfig", "vis/a.txt", "vis/in/away", "vis/sub"], [], ["[bv]"]], "登记的软链接自己放在藏着的目录里，也得走得通");

  // 真起跑时这张表在子进程里算（盘断着会一直等），算出来的一样。
  const { codex } = await planCodex(tucked.confine, "linux");
  const ours = (table: object) => Object.entries(table).filter(([path]) => path.startsWith(base));
  assert.deepEqual([ours(codex.permissions.filesystem), codex.home], [ours(tucked.filesystem), at("home/bots/b1")]);

  // 家目录经软链接登记：codex 只让写真实位置，工作目录和告诉模型的家目录跟着用真实位置，原来的写法还读得到。
  const moved = plan(["vis"], [], "home/linkbots/b1");
  assert.deepEqual([moved.write, moved.read], [["bots/b1"], [".gitconfig", "linkbots/b1", "vis"]]);
  assert.deepEqual([moved.confine.codex.home, plannedHere(moved.confine, "darwin").codex.home], [at("home/bots/b1"), at("home/bots/b1")]);
  const bot = { name: "b", persona: "", homeDir: at("home/linkbots/b1"), taskId: "t" } as BotRow;
  assert.ok(botStanding(bot, "", at("home/bots/b1")).includes(`工作目录 ${at("home/bots/b1")} `), "照这个写法写得进去");
  assert.equal(botStanding(bot, "", bot.homeDir), botStanding(bot, ""), "两个写法一样就不多说");

  // 项目里的软链接：不绕圈的跟原来的位置一样拆开；绕圈的、列不出来的都说得出是哪一处、为什么。
  for (const dir of ["home/web/real/[sec]", "home/web/shut/[sec]", "home/deep/kid"]) mkdirSync(at(dir), { recursive: true });
  writeFileSync(at("home/web/real/a.txt"), "");
  symlinkSync(at("home/web/real"), at("home/web/alias"));
  symlinkSync(at("home/web"), at("home/web/real/back"));
  symlinkSync(at("home/deep"), at("home/web/todeep"));
  symlinkSync(at("home/nowhere"), at("home/web/broken"));
  chmodSync(at("home/web/shut"), 0o311);
  try {
    const web = plan(["web", "deep/kid"], ["web/real/[sec]", "web/shut/[sec]"]);
    assert.deepEqual([web.read, web.none], [[".gitconfig", "deep/kid", "web/alias/a.txt", "web/real/a.txt", "web/todeep/kid"], []], "两条路都读得到，藏着的两条路都没有");
    assert.deepEqual(shutIn(web), ["web/alias/back", "web/real/back", ...process.getuid?.() === 0 ? [] : ["web/shut"]], "断掉的软链接本来就谁也读不了，不提");
    assert.match(unreadableLines(web.confine.codex.skipped), /back：.*软链接绕回/);
    if (process.getuid?.()) assert.match(unreadableLines(web.confine.codex.skipped), /shut：目录列不出来（EACCES）/);
  } finally { chmodSync(at("home/web/shut"), 0o755); }

  // 名单本身就放不下：能放多少放多少，没放下的一个不漏地说出来，参数永远在上限以内。
  const names = Array.from({ length: 1500 }, (_, i) => `many/${"名字很长的项目".repeat(3)}${i}`);
  const many = plan(names);
  const bytes = codexConfinedExecArgs(many.confine, "linux").map((arg) => Buffer.byteLength(arg));
  assert.ok(Math.max(...bytes) < 131_072, `一个参数 ${Math.max(...bytes)} 字节`);
  const left = shutIn(many);
  assert.ok(left.length > 0 && many.read.length > 100 && many.read[0] === ".gitconfig", "先放少不了的");
  assert.deepEqual([...many.read.slice(1), ...left].sort(), [...names].sort());
  assert.match(unreadableLines(many.confine.codex.skipped), / 等 \d+ 处（没列全/, "上千处不全写出来");
  assert.ok(Object.keys(many.filesystem).includes("/usr"), "系统目录在项目前面");

  for (let i = 0; i < 1500; i++) writeFileSync(at(`home/vis/sub/${i}`), "");
  mkdirSync(at("home/vis/sub/[sec]"));
  const crowded = plan(["vis/sub", "vis/in"], ["vis/sub/[sec]"]);
  assert.deepEqual(crowded.read, [".gitconfig", "vis/in"], "列不下的不开，别的照开");
  assert.deepEqual(shutIn(crowded), ["vis/sub"], "并且说得出是哪个项目");
  assert.deepEqual([plannedHere(crowded.confine, "darwin").codex.skipped, shutIn(plain)], [[], []]);

  // 告诉 Bot 的和起跑用的是同一份：定下来之后目录里多出再多东西，两边都不变。没定过的不许起，不会悄悄另算一份。
  mkdirSync(at("home/busy/src/[sec]"), { recursive: true });
  writeFileSync(at("home/busy/src/readme.txt"), "");
  const busy = plan(["busy"], ["busy/src/[sec]"]);
  const start = () => JSON.stringify([codexConfinedExecArgs(busy.confine, "linux"), codexThreadSandbox(busy.confine), busy.confine.codex.skipped]);
  const before = start();
  for (let i = 0; i < 1500; i++) writeFileSync(at(`home/busy/src/${i}`), "");
  assert.equal(start(), before);
  assert.deepEqual([shutIn(busy), busy.read], [[], [".gitconfig", "busy/src/readme.txt"]], "原来就在的照样读得到");
  assert.deepEqual(shutIn(plan(["busy"], ["busy/src/[sec]"])), ["busy/src"], "下一轮重新定，放不下就说");
  const { codex: _, ...unplanned }: WriteConfinement = busy.confine;
  assert.throws(() => codexConfinedExecArgs(unplanned, "linux"), /还没定下来/);
  assert.throws(() => codexThreadSandbox(unplanned), /还没定下来/);

  // codex 自己的程序：问它在哪，整个安装目录放进来。
  mkdirSync(at("home/cx/bin"), { recursive: true });
  writeFileSync(at("home/cx/codex-package.json"), "{}");
  const cli = (name: string, body: string) => { const file = at(`cli/${name}`); mkdirSync(at("cli"), { recursive: true }); writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); return file; };
  const binBefore = process.env.NAVI_TEST_AGENT_BIN;
  process.env.NAVI_TEST_AGENT_BIN = at("cli");
  try {
    const ask = (bin: string) => ({ bin, cwd: base, env: {} });
    const good = cli("good", `echo '${at("home/cx/bin/codex")}'`);
    const broken = cli("broken", "echo 'bwrap: No permissions' >&2; exit 1");
    assert.deepEqual((await withCodexProgram(plain.confine, ask(good), true, "linux")).readFiles, [at("home/.gitconfig"), at("home/cx")]);
    await assert.rejects(withCodexProgram(plain.confine, ask(broken), true, "linux"), /不能当 Bot.*bwrap: No permissions/, "沙箱起不来就不跑，说清原因");
    assert.equal(await withCodexProgram(plain.confine, ask(broken), false, "linux"), plain.confine, "不用工具的调用照旧跑");
    assert.equal(await withCodexProgram(plain.confine, ask(broken), true, "darwin"), plain.confine, "macOS 不问");
  } finally {
    if (binBefore === undefined) delete process.env.NAVI_TEST_AGENT_BIN; else process.env.NAVI_TEST_AGENT_BIN = binBefore;
  }

  assert.equal(botAgentRefusal("codex", "linux", false), null);
  assert.match(botAgentRefusal("codex", "linux", true) ?? "", /root/, "root 改得动内核参数，沙箱关不住");
  assert.equal(botAgentRefusal("codex", "darwin", true), null);
  assert.equal(botAgentRefusal("claude", "linux", true), null);
}
