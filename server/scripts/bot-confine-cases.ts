// test-bots.ts 的沙箱那一段：Bot 的读写范围怎么写给 claude、codex，起跑前怎么查盘。真 CLI 的表现写在各自的源文件里，这里钉写法。
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { relocatedLines } from "../src/bot/confine.js";
import { botAgentRefusal } from "../src/bot/registry.js";
import * as confine from "../src/executors/write-confine.js";
import { codexLinuxCases } from "./bot-codex-linux-cases.js";
import { plannedHere, surveyedHere } from "./surveyed-here.js";

export async function runBotConfineCases(stage: string): Promise<void> {
  // 读是白名单：拒读区里开口，开口里再拒；更具体的说了算，同一路径既拒又开按开。重叠的几种都在这里。
  const box = surveyedHere({
    writeRoot: "/Users/me/.navi/bots/b1",
    protectedPaths: ["/srv/parent/visible-child", "/Users/me/code/navi/"],
    hiddenPaths: ["/Users", "/Users/me", "/srv/parent", "/Users/me/code/navi/data", "/Users/me/code/navi", "/Users/me/.navi/bots", "~/x"],
    readFiles: ["/Users/me/.gitconfig"],
  });
  const scope = confine.readScope(box);
  assert.equal(scope.denied.includes("/Users/me/code/navi"), false, "同一路径既拒又开：那就是看得见的那个项目本身");
  assert.ok(scope.denied.includes("/srv/parent") && scope.denied.includes("/Users"), "看不见的父项目整片拒读，不因为里面有可见子项目而放弃");
  const settings = confine.claudeConfinedSettings(box) as {
    permissions: { allow: string[]; deny: string[]; defaultMode: string };
    sandbox: { enabled: boolean; allowUnsandboxedCommands: boolean; filesystem: { denyRead: string[]; allowRead: string[] } };
  };
  const { allow, deny } = settings.permissions;
  assert.equal(settings.permissions.defaultMode, "acceptEdits");
  assert.equal(settings.sandbox.enabled, true);
  assert.equal(settings.sandbox.allowUnsandboxedCommands, false, "不许出沙箱重跑");
  for (const rule of ["Read(//srv/parent/visible-child/**)", "Read(//Users/me/code/navi/**)", "Read(//Users/me/.navi/bots/b1/**)", "Read(//Users/me/.gitconfig)"]) {
    assert.ok(allow.includes(rule), `读工具只按开口放行：${rule}：${allow.join()}`);
  }
  assert.equal(allow.some((rule) => rule === "Read" || rule === "Glob" || rule === "Grep"), false, "不再整片放行读工具");
  for (const rule of ["Read(//Users/me/code/navi/data/**)", "Edit(//Users/me/code/navi/data/**)", "Edit(//Users/me/code/navi/**)", "Edit(//srv/parent/visible-child/**)"]) {
    assert.ok(deny.includes(rule), `${rule}：${deny.join()}`);
  }
  assert.equal(deny.some((rule) => rule === "Read(//Users/**)" || rule === "Read(//srv/parent/**)" || rule.includes("bots/b1")), false,
    "整片的拒读区不进读工具的 deny（会把开口一起压死），家目录不拒写");
  assert.deepEqual(settings.sandbox.filesystem.allowRead.sort(),
    ["/Users/me/.gitconfig", "/Users/me/.navi/bots/b1", "/Users/me/code/navi", "/srv/parent/visible-child"]);
  for (const path of ["/Users", "/srv/parent", "/Users/me/code/navi/data", "/Users/me/.navi/bots"]) {
    assert.ok(settings.sandbox.filesystem.denyRead.includes(path), `沙箱拒读 ${path}`);
  }
  assert.deepEqual(confine.CLAUDE_CONFINED_ARGS, ["--permission-mode", "acceptEdits"]);
  assert.deepEqual(confine.claudeConfinedExtraArgs([
    "--dangerously-skip-permissions", "--settings", "{}", "--add-dir=/", "--setting-sources", "user", "--verbose",
  ]), ["--verbose"], "能把沙箱改回去的 profile 参数全摘掉");

  const planned = plannedHere(box, "darwin");
  const table = planned.codex.permissions.filesystem;
  assert.equal(table["/"], "read");
  assert.equal(table["/Users"], "none");
  assert.equal(table["/srv/parent"], "none");
  assert.equal(table["/srv/parent/visible-child"], "read", "看不见的父项目里，看得见的子项目单独开口");
  assert.equal(table["/Users/me/code/navi"], "read");
  assert.equal(table["/Users/me/code/navi/data"], "none", "开口里再拒");
  assert.equal(table["/Users/me/.navi/bots"], "none");
  assert.equal(table[box.writeRoot], "write");
  assert.equal(table["/Users/me/.gitconfig"], "read");
  const exec = confine.codexConfinedExecArgs(planned);
  assert.ok(exec.includes('approval_policy="never"') && exec.includes('default_permissions="navi_bot"'), exec.join(" "));
  assert.ok(exec.some((arg) => arg.startsWith("permissions.navi_bot.filesystem={") && arg.includes('"/srv/parent"="none"')), exec.join(" "));
  assert.equal(exec.some((arg) => arg.includes("sandbox")), false, "不再传 --sandbox：会盖掉配置档");
  assert.deepEqual(confine.codexConfinedExtraArgs([
    "--yolo", "-s", "danger-full-access", "--sandbox=danger-full-access", "-a", "on-request", "--add-dir", "/",
    "-c", 'sandbox_mode="danger-full-access"', "--config=approval_policy=\"on-request\"",
    "-c", "sandbox_workspace_write.writable_roots=[\"/\"]", "-c", "profiles.x.sandbox_mode=\"danger-full-access\"",
    "-p", "x", "--profile=x", "-c", "profile=x", "-c", "default_permissions=x", "-c", "permissions.x.filesystem={}",
    "-c", 'model="o3"', "--json",
  ]), ["-c", 'model="o3"', "--json"], "codex 能放宽沙箱的参数与配置覆盖全摘掉，别的留着");
  assert.deepEqual(confine.codexThreadSandbox(planned), { config: { default_permissions: "navi_bot", permissions: { navi_bot: { filesystem: table } } } });
  assert.deepEqual(confine.codexThreadSandbox(), { sandbox: "danger-full-access" }, "普通任务不变");
  assert.deepEqual(confine.codexTurnSandboxPolicy(box), {}, "回合不传 sandboxPolicy，免得盖掉线程的配置档");
  assert.deepEqual(confine.codexTurnSandboxPolicy(), { sandboxPolicy: { type: "dangerFullAccess" } });

  // 目录名带通配字符：规则、沙箱、codex 各有各的写法，写错了就对不上、漏读。真 CLI 的表现见 claude-paths.ts、codex-paths.ts。
  if (process.platform !== "win32") {
    const odd = surveyedHere({
      writeRoot: "/U/me/bots/b1",
      protectedPaths: ["/U/vis", "/U/[bv] (1)", "/U/[hp]/kid", "/U/a]b", "/U/q?v", "/U/s*v"],
      hiddenPaths: ["/U", "/U/vis/[sec]", "/U/vis/plain", "/U/vis/w*q?", "/U/vis/b\\k[1]", "/U/[bv] (1)/x", "/U/[hp]", "/U/a]b/x", "/opt/[o]/p"],
    });
    type Claude = { permissions: { allow: string[]; deny: string[] }; sandbox: { filesystem: { denyRead: string[]; allowRead: string[] } } };
    const mac = confine.claudeConfinedSettings(odd, "darwin") as Claude;
    const has = (list: string[], wanted: string[]) => { for (const one of wanted) assert.ok(list.includes(one), `${one}：${list.join("  ")}`); };
    has(mac.permissions.allow, ["Read(//U/vis/**)", "Read(//U/\\\\[bv] \\(1\\)/**)", "Read(//U/a]b/**)", "Read(//U/s\\\\*v/**)"]);
    assert.equal(mac.permissions.allow.some((rule) => rule.includes("q?v")), false, "`?` 转义不了，放行会连邻居一起放");
    for (const tool of ["Read", "Edit"]) has(mac.permissions.deny, [`${tool}(//U/vis/\\\\[sec]/**)`, `${tool}(//U/vis/plain/**)`, `${tool}(//U/vis/w\\\\*q?/**)`, `${tool}(//U/vis/b\\\\\\\\k\\\\[1]/**)`]);
    has(mac.sandbox.filesystem.denyRead, ["/U", "/U/vis/plain", "/U/vis/[[]sec]", "/U/vis/w?q?", "/U/vis/b\\k[[]1]", "/U/[[]bv] (1)/x", "/U/a]b/x"]);
    has(mac.sandbox.filesystem.denyRead, ["/U/[[x]hp]"]);
    has(mac.sandbox.filesystem.allowRead, ["/U/vis", "/U/[[]bv] (1)", "/U/[[]bv] (1)/**/*", "/U/[[]hp]/kid/**/*", "/[U]/a]b", "/[U]/a]b/**/*"]);
    assert.equal(mac.sandbox.filesystem.allowRead.some((path) => /q\?v|s.v/.test(path)), false, "没有精确写法的不放行");
    // claude 拿放行里的字符组换成 x 的样本去对拒读，对上了就给放行让路：落在开口里的拒读一条都不能对上。
    const sample = (path: string) => path.replace(/\[[^\]]*\]|[*?]+/g, "x");
    assert.deepEqual(["/U/[[]bv] (1)/**/*", "/[U]/a]b/**/*", "/U/[[]hp]/kid"].map(sample), ["/U/xbv] (1)/x/x", "/x/a]b/x/x", "/U/xhp]/kid"]);

    const linux = (confine.claudeConfinedSettings(odd, "linux") as Claude).sandbox.filesystem;
    assert.equal(linux.denyRead.some((path) => /[*?[\]]/.test(path)), false, `Linux 上通配写法的拒读会整条作废，只写确切路径：${linux.denyRead.join("  ")}`);
    has(linux.denyRead, ["/U", "/U/vis", "/opt"]);
    assert.deepEqual(linux.allowRead, ["/U/me/bots/b1", "/U/[[]hp]/kid"], "把它包在里面的开口收回，别的照开");

    const oddPlan = plannedHere(odd, "darwin");
    const codex = oddPlan.codex.permissions.filesystem;
    for (const path of ["/U/vis/[[]sec]", "/U/vis/w[*]q[?]", "/U/vis/b?k[[]1]", "/U/[[]bv] (1)/x", "/opt/[[]o]/p"]) assert.deepEqual([codex[path], codex[`${path}/**`]], ["none", "none"], path);
    assert.equal(codex["/U/vis/plain"], "none");
    assert.equal(Object.keys(codex).some((path) => path.includes("hp]")), false, "外面已经整片拒掉的不写：通配写法的拒读压过一切，里面的开口会开不了");
    assert.deepEqual(codex[":workspace_roots"], { ".": "read" });
    const profile = (confine.codexThreadSandbox(oddPlan) as { config: { permissions: { navi_bot: { workspace_roots: unknown } } } }).config.permissions.navi_bot;
    assert.deepEqual(profile.workspace_roots, { "/U/[bv] (1)": true, "/U/[hp]/kid": true, "/U/a]b": true, "/U/q?v": true, "/U/s*v": true }, "放行的带通配字符进不了文件系统表");
    assert.ok(confine.codexConfinedExecArgs(oddPlan).some((arg) => arg.startsWith('permissions.navi_bot.workspace_roots={"/U/[bv] (1)"=true')));
    assert.equal(":workspace_roots" in table, false, "名字普通的不加");
  }

  if (process.platform !== "win32") {
    await runLinkCases(realpathSync(stage));
    // Linux 上 codex 的表是另一种写法。
    await codexLinuxCases(stage);
  }

  // Windows：规则写法、大小写、方括号、文件本身；命令行工具整个关掉；不传会改目录权限的沙箱。真 CLI 的行为见 claudeWindowsSettings。
  const win = confine.claudeConfinedSettings({
    writeRoot: "C:\\Users\\me\\.navi\\bots\\b1",
    protectedPaths: ["D:\\Work\\Vis\\", "D:\\hid\\[kid]", "C:\\Users\\me\\.navi\\bots\\b1"],
    hiddenPaths: ["C:\\Users\\me", "D:\\hid", "d:\\work\\vis\\INNER", "D:\\Work\\Vis\\[sec]", "d:\\WORK\\vis", "D:\\Work\\Vis\\navi.db"],
    readFiles: ["C:\\Users\\me\\.gitconfig"], disk: { real: {}, alsoHidden: [], shut: [], links: {}, stuck: [] },
  }, "win32") as { permissions: { allow: string[]; deny: string[] }; sandbox: unknown };
  for (const rule of ["Read(//d/Work/Vis/**)", "Read(//d/hid/\\[kid]/**)", "Read(//c/Users/me/.navi/bots/b1/**)", "Read(//c/Users/me/.gitconfig)"]) {
    assert.ok(win.permissions.allow.includes(rule), `${rule}：${win.permissions.allow.join()}`);
  }
  for (const rule of ["Bash", "PowerShell", "Edit(//d/Work/Vis/**)", "Read(//d/work/vis/INNER/**)", "Edit(//d/work/vis/INNER/**)", "Read(//d/Work/Vis/\\[sec]/**)", "Read(//d/Work/Vis/navi.db)"]) {
    assert.ok(win.permissions.deny.includes(rule), `${rule}：${win.permissions.deny.join()}`);
  }
  assert.equal(win.permissions.deny.some((rule) => /^\w+\(\/\/d\/(hid|WORK\/vis)(\/\*\*)?\)$/.test(rule) || rule.startsWith("Read(//c/") || rule.includes("bots/b1")), false,
    `整片的拒读区、只差大小写的可见项目、家目录都不进 deny：${win.permissions.deny.join()}`);
  assert.deepEqual(win.sandbox, { enabled: false });
  await assert.rejects(confine.planCodex(box, "win32"), /权限/, "codex 在 Windows 上靠改目录权限挡读取，不许起");
  assert.equal(botAgentRefusal("claude", "win32"), null);
  assert.match(botAgentRefusal("codex", "win32") ?? "", /codex 在 Windows 上不能当 Bot/);
  assert.match(botAgentRefusal("antigravity", "win32") ?? "", /只能用 claude/);
  assert.equal(botAgentRefusal("codex", "darwin"), null);

  // Windows 上盘上的事：替人答读取询问的那道钩子（真机表现见 claude-read-gate.ts 头部）、起跑前的查盘（disk-survey.ts）。
  const drives = {
    writeRoot: "C:\\Users\\me\\.navi\\bots\\b1", protectedPaths: ["\\\\nas\\work\\Vis", "Z:\\dead"], hiddenPaths: ["C:\\Users\\me", "\\\\NAS\\work\\vis\\Inner", "Y:\\Vis\\Two"],
  };
  type WindowsSettings = { permissions: { allow: string[]; deny: string[] }; hooks: { PermissionRequest: { hooks: { args: string[] }[] }[] } };
  const scopeOf = (settings: WindowsSettings) => JSON.parse(Buffer.from(settings.hooks.PermissionRequest[0]!.hooks[0]!.args.at(-1)!, "base64").toString()) as { open: string[]; denied: string[] };
  const share = confine.claudeConfinedSettings({ ...drives, disk: {
    real: { "//nas/work/Vis": "//nas/work/Vis" }, alsoHidden: ["//nas/work/Vis/Two"], shut: [{ path: "Z:/dead", why: "x" }], links: {}, stuck: [],
  } }, "win32") as WindowsSettings;
  assert.ok(share.permissions.allow.includes("Read(//nas/work/Vis/**)"), share.permissions.allow.join());
  assert.equal(share.permissions.allow.some((rule) => rule.includes("dead")), false, "读不到的项目不放行");
  for (const rule of ["Read(//NAS/work/vis/Inner/**)", "Read(//nas/work/Vis/Two/**)"]) assert.ok(share.permissions.deny.includes(rule), share.permissions.deny.join());
  assert.deepEqual(scopeOf(share), { open: ["C:/Users/me/.navi/bots/b1", "//nas/work/Vis"], denied: ["//NAS/work/vis/Inner", "//nas/work/Vis/Two"] });
  assert.deepEqual(scopeOf(confine.claudeConfinedSettings(drives, "win32") as WindowsSettings).open, ["C:/Users/me/.navi/bots/b1"], "没查过盘就只剩家目录");
  assert.equal("hooks" in confine.claudeConfinedSettings(box, "darwin"), false, "macOS 不加钩子");

  const gate = await import("../src/executors/claude-read-gate.js");
  const shares = { open: ["//nas/work/Vis", "Z:/Vis", "//nas/up/a.txt"], denied: ["//nas/work/vis/Inner", "Z:/Vis/Inner", "//nas/work/Vis/pk/In", "Z:/Vis/pk/In"] };
  // 盘上：jin → Inner，jout → 外面，jpk → pk（里面套着 In），jsub → sub；INNER~1 是 Inner 的短名；nope 开头的不存在。
  const real = (path: string) => /\/nope/.test(path) ? null : path.replace(/^z:/i, "//nas/work").replace(/\/jout\b/, "/../other").replace("/Vis/../other", "/other")
    .replace(/\/(jin|INNER~1)\b/, "/Inner").replace(/\/jpk\b/, "/pk").replace(/\/jsub\b/, "/sub");
  const asks = (tool: string, input: Record<string, unknown>, cwd = "C:\\b1") => gate.readAllowed(shares, { tool_name: tool, tool_input: input, cwd }, real);
  for (const path of [
    "\\\\nas\\work\\Vis\\a.md", "//NAS/WORK/vis/sub/a.md", "z:\\vis\\a.md", "\\\\nas\\up\\a.txt", "\\\\nas\\work\\Vis",
    "Z:\\Vis\\note~1.md", "\\\\nas\\work\\Vis\\back~2024\\a..b.md", "Z:\\Vis\\a...b.md", "Z:\\Vis\\x\\..\\a.md", "Z:\\Vis\\jsub\\a.md", "Z:\\Vis\\nope.md",
  ]) assert.ok(asks("Read", { file_path: path }), path);
  for (const path of [
    "\\\\nas\\work\\Vis\\INNER\\a.md", "Z:\\Vis\\Inner", "\\\\nas\\work\\Vis2\\a.md", "\\\\nas\\work", "\\\\other\\work\\Vis\\a.md", "D:\\Vis\\a.md", "a.md",
    "\\\\nas\\work\\Vis\\x\\..\\Inner\\a.md", "\\\\nas\\work\\Vis\\Inner.\\a.md", "\\\\nas\\work\\Vis\\Inner \\a.md", "\\\\nas\\work\\Vis\\INNER~1\\a.md",
    "\\\\nas\\work\\Vis\\a.md::$DATA", "\\\\?\\UNC\\nas\\work\\Vis\\a.md", "\\\\.\\Z:\\Vis\\a.md", "Z:\\Vis\\jin\\a.md", "Z:\\Vis\\jout\\a.md", "Z:\\Vis\\nope~1.md",
  ]) assert.equal(asks("Read", { file_path: path }), false, path);
  assert.ok(asks("Grep", { pattern: "x", path: "\\\\nas\\work\\Vis" }) && asks("Grep", { pattern: "x" }, "\\\\nas\\work\\Vis") && asks("Grep", { pattern: "x", path: "Z:\\Vis\\jsub" }));
  assert.equal(asks("Grep", { pattern: "x" }) || asks("Grep", { pattern: "x", path: "\\\\nas\\work" }), false);
  assert.ok(asks("Read", { file_path: "Z:\\Vis\\jpk\\a.md" }));
  assert.equal(asks("Grep", { pattern: "x", path: "Z:\\Vis\\jpk" }) || asks("Glob", { pattern: "\\\\nas\\work\\Vis\\jpk\\**\\*" }), false, "经联接搜一个里面还套着拒读项的目录：拒读规则对不上搜出来的路径");
  for (const input of [
    { pattern: "**/*.md", path: "Z:\\Vis" }, { pattern: "\\\\nas\\work\\Vis\\**\\*.md" }, { pattern: "Z:/Vis/{a,b}/*" }, { pattern: "a..b*", path: "Z:\\Vis" },
    { pattern: "Z:/Vis/a..b/*.md" }, { pattern: "Z:/Vis/a(1)!/*" }, { pattern: "Z:/Vis/back~2/*" }, { pattern: "Z:/Vis/a.md" },
  ]) assert.ok(asks("Glob", input), JSON.stringify(input));
  for (const input of [{ pattern: "//nas/work/*/a" }, { pattern: "../*", path: "Z:\\Vis" }, { pattern: "Z:/Vis/*/../../other/*" }, { pattern: "//nas/work/Vis/Inner/*" }, { pattern: "//nas/other/*", path: "Z:\\Vis" }, { pattern: "Z:/*" }]) {
    assert.equal(asks("Glob", input), false, JSON.stringify(input));
  }
  assert.equal(asks("Write", { file_path: "\\\\nas\\work\\Vis\\a.md" }) || asks("Bash", { command: "ls" }), false, "只答读，别的不表态");

  const { lineage, tailsInside } = await import("../src/executors/file-identity.js");
  // 盘上：[卷, 编号, 时间]，没写时间就按编号来。没列的是「确实没有」；null 是答不上来。//pc 就是这台电脑自己，//vm 是另编了一套号、
  // 转手把 D: 开出来的（虚拟机、WSL 那种）；//pc/deep 的根开在 D:/x/sub 上。
  const ids: Record<string, [number, number, number?] | null> = {
    "//pc/d$": [1, 5], "//pc/d$/x": [1, 70], "//pc/d$/x/in": [1, 71], "D:": [1, 5], "D:/x": [1, 70], "D:/x/in": [1, 71], "D:/work": [1, 60], "D:/x/.cfg": [1, 73],
    "//pc/deep": [1, 75], "//pc/deep/in": [1, 76], "//vm/d": [9, 905, 5], "//vm/d/x": [9, 970, 70], "//vm/d/x/in": [9, 971, 71], "//vm/d/x/dark": null,
    "C:": [4, 5], "C:/y": [4, 90], "C:/y/in": [4, 92], "C:/me": [4, 93], "C:/me/.cfg": [4, 94],
    "//nas/a": [2, 80], "//nas/a/x": [2, 90], "//nas/a/x/.cfg": [2, 95], "//nas/b": [3, 81], "//nas/b/z": [3, 82], "W:": [3, 81], "W:/z": [3, 82], "//off/s": null, "D:/locked": null, "D:/locked/x": [1, 72],
  };
  const idOf = async (path: string) => {
    const id = ids[path];
    if (!id) return id === null ? null : "absent" as const;
    const time = BigInt(id[2] ?? id[1]) * 10_000_000_000n;
    return { dev: BigInt(id[0]), ino: BigInt(id[1]), born: time, changed: time };
  };
  const tails = async (open: string, hidden: string, real = hidden) => tailsInside((await lineage(open, idOf))!, { named: (await lineage(hidden, idOf))!, placed: (await lineage(real, idOf))! }, idOf);
  assert.deepEqual(await tails("//pc/d$/x", "D:/x/in/deep"), ["/in/deep"], "本地写法登记的，认得出套在共享写法的项目里");
  assert.deepEqual(await tails("D:/x", "//pc/d$/x/in"), ["/in"], "反过来也认得出");
  assert.deepEqual(await tails("D:/x", "D:/x/in"), ["/in"]);
  assert.deepEqual(await tails("//vm/d/x", "D:/x/in"), ["/in"], "对面另编了一套号：同一段走过去建的时间对得上");
  assert.deepEqual(await tails("D:/x", "//vm/d/x/in"), ["/in"], "反过来也一样");
  assert.deepEqual(await tails("//vm/d/x", "D:/x/dark"), ["/dark"], "对面那一个问不出来：宁可多拒");
  // 确认不在里面的几种凭据。
  assert.deepEqual(await tails("D:/x", "C:/me/.cfg"), [], "本机两个卷：名字一样也不是一处");
  assert.deepEqual(await tails("//nas/a/x", "C:/me/.cfg"), [], "本机的往上问到了卷的根；项目里同名的那个是另一个");
  assert.deepEqual(await tails("//nas/a/x", "C:/y/in"), [], "编号碰巧一样，走过去没有那一段");
  assert.deepEqual(await tails("D:/x", "//nas/b/z"), [], "不在同一个卷上");
  assert.deepEqual(await tails("D:/x", "//pc/d$/work"), [], "共享的根就在项目上面，一层不缺");
  assert.deepEqual(await tails("//pc/d$/x", "D:/x"), [], "同一个目录登记了两次，看得见的说了算");
  // 没有凭据的不能当成不在里面。
  assert.equal(await tails("D:/x", "//pc/deep/in"), null, "自己开的共享，根开在哪儿看不出来");
  for (const hidden of ["//nas/b/z", "//nas/a/x/.cfg", "//pc/d$/work"]) assert.equal(await tails("//nas/a/x", hidden), null, `两头都在网络上：${hidden}`);
  assert.equal(await tails("//nas/a/x", "W:/z", "//nas/b/z"), null, "映射成盘符的也算在网络上");
  assert.ok(await lineage("D:/gone/x", idOf), "盘在、目录没了，算核清了");
  for (const path of ["//off/s/x", "E:/x", "//gone/s/x", "D:/locked/x"]) assert.equal(await lineage(path, idOf), null, `${path}：主机不通、盘没接上、中间有一层问不出来，都不算核清`);

  const disk = await import("../src/executors/disk-survey.js");
  const at = (path: string, there = true, numbered = there, where: string | null = path) => ({ path, real: where, there, numbered });
  const opens = ["//nas/a", "Z:/m", "//nas/gone", "//dav/x", "D:/ram", "//slow/x", "D:/l"];
  const clear = (hidden: string) => opens.map((open) => ({ open, hidden, tails: open === "Z:/m" ? ["/in"] : [] }));
  const answers = [at("//nas/a"), at("Z:/m", true, true, "//pc/m"), at("//nas/gone", false), at("//dav/x", true, false), at("D:/ram", true, true, null), at("D:/l")];
  const whole = disk.readSurvey({ opens, hidden: ["D:/h", "//far/h"], others: [] }, [...answers, ...clear("D:/h"), ...clear("//far/h")], "没回应");
  assert.deepEqual(whole.alsoHidden, ["Z:/m/in", "//pc/m/in"], "登记的写法和真实路径两种都拒");
  assert.deepEqual(whole.shut.map(({ path }) => path), ["//nas/gone", "//dav/x", "D:/ram", "//slow/x"], "打不开、没编号、真实位置问不出来、没答的不放行");
  assert.match(whole.shut[3]!.why, /没回应/);
  const part = disk.readSurvey({ opens, hidden: ["D:/h", "//far/h/secret-name"], others: [] }, [...answers, ...clear("D:/h")], "没回应");
  assert.deepEqual(part.shut.map(({ path }) => path), opens, "有一个隐藏目录没核清就都不放行：别的主机上的、本地盘上的项目也一样");
  assert.ok(part.shut.at(-1)!.why.includes("//far 上") && !JSON.stringify(part.shut).includes("secret-name"), "只说在哪台主机上，不把看不见的项目告诉 Bot");
  const murky = disk.readSurvey({ opens: ["//nas/a", "D:/l"], hidden: ["//far/h/secret-name", "//pc/h/secret-name"], others: [] }, [
    at("//nas/a"), at("D:/l"), ...["//nas/a", "D:/l"].map((open) => ({ open, hidden: "//far/h/secret-name", tails: open === "D:/l" ? [] : null })), ...["//nas/a", "D:/l"].map((open) => ({ open, hidden: "//pc/h/secret-name", tails: null })),
  ], "没回应");
  assert.deepEqual(murky.shut.map(({ path }) => path), ["//nas/a", "D:/l"], "问全了也说不准的，不能当成核清了");
  assert.ok(/也在网络上（\/\/far、\/\/pc）/.test(murky.shut[0]!.why) && /登记在 \/\/pc 上/.test(murky.shut[1]!.why) && !JSON.stringify(murky.shut).includes("secret-name"), JSON.stringify(murky.shut));
  assert.deepEqual(disk.readSurvey({ opens: ["D:/l", "D:/k"], hidden: ["D:/h"], others: [] }, [at("D:/l"), at("D:/k"), { open: "D:/l", hidden: "D:/h", tails: [] }], "").shut.map(({ path }) => path), ["D:/k"], "核到哪个放行哪个");
  const [dirA, linkA] = [join(stage, "survey", "a"), join(stage, "survey-link")];
  mkdirSync(join(dirA, "in"), { recursive: true });
  symlinkSync(join(stage, "survey"), linkA);
  const live = await disk.surveyDisk({ opens: [join(linkA, "a"), join(stage, "survey", "nope")], hidden: [join(dirA, "in")], others: [] }, 20_000);
  assert.equal(live.real[join(linkA, "a")], realpathSync(dirA), "真起子进程，联接解得开");
  assert.deepEqual(live.shut.map(({ path }) => path), [join(stage, "survey", "nope")]);
  const began = Date.now();
  const late = await disk.surveyDisk({ opens: [dirA], hidden: [], others: [] }, 1);
  assert.ok(Date.now() - began < 1500 && /秒没有回应/.test(late.shut[0]!.why), "到点就走，不等子进程");
}

/** macOS / Linux 上用软链接登记的项目：看得见的、看不见的，两种写法都要认得。查盘真起子进程。 */
async function runLinkCases(stage: string): Promise<void> {
  const at = (path: string) => join(stage, "links", path);
  for (const dir of ["bot", "vis/psl", "real/plv/sec", "real/two", "deep/x/y", "deep/x/z", "dots"]) mkdirSync(at(dir), { recursive: true });
  for (const [link, to] of [
    ["psl", at("vis/psl")], ["plv", at("real/plv")], ["two", "two-b"], ["two-b", at("real/two")], ["dx", "x/../deep/x"], ["x", at("real")],
    ["later", at("vis/not-yet")], ["loop", at("loop")], ["cfg", at("dots")],
  ]) symlinkSync(to!, at(link!));
  type Claude = { permissions: { allow: string[]; deny: string[] }; sandbox: { filesystem: { denyRead: string[]; allowRead: string[] } } };
  const given = {
    writeRoot: at("bot"), protectedPaths: ["vis", "plv", "two", "deep/x/y"].map(at),
    hiddenPaths: [at(""), ...["psl", "real/plv/sec", "deep/x/z", "later", "loop", "dots"].map(at)], readFiles: [at("cfg")],
  };
  const box = await confine.withDiskSurvey(given);
  assert.deepEqual(box.disk!.shut, []);
  assert.deepEqual(["psl", "two", "later", "loop", "vis"].map((path) => box.disk!.real[at(path)]), ["vis/psl", "real/two", "vis/not-yet", "loop", "vis"].map(at),
    "一串链接解到头，指着还没有的地方的也解开，绕成圈的就是它自己");
  const has = (list: string[], wanted: string[]) => { for (const one of wanted) assert.ok(list.includes(one), `${one}：${list.join("  ")}`); };

  const mac = confine.claudeConfinedSettings(box, "darwin") as Claude;
  has(mac.permissions.allow, ["plv", "real/plv", "two", "real/two"].map((path) => `Read(/${at(path)}/**)`));
  for (const tool of ["Read", "Edit"]) has(mac.permissions.deny, ["vis/psl", "vis/not-yet", "real/plv/sec", "plv/sec"].map((path) => `${tool}(/${at(path)}/**)`));
  has(mac.sandbox.filesystem.denyRead, ["vis/psl", "real/plv/sec"].map(at));
  has(mac.sandbox.filesystem.allowRead, ["plv", "real/plv", "two", "two-b", "real/two"].map(at));
  assert.equal(mac.sandbox.filesystem.allowRead.includes(at("dots")), false, "git 配置目录是链到隐藏项目的软链接：不能因为它把整个项目放开");
  const codex = plannedHere(box, "darwin").codex.permissions.filesystem;
  assert.deepEqual(["vis/psl", "real/plv/sec", "real/plv", "real/two", "bot"].map((path) => codex[at(path)]), ["none", "none", "read", "read", "write"]);
  assert.deepEqual(["plv", "two", "two-b", "psl"].filter((path) => at(path) in codex), [], "只写真实位置");
  assert.equal(relocatedLines(box, "codex", "darwin"), [["plv", "real/plv"], ["two", "real/two"]].map(([from, to]) => `- ${at(from!)} → ${at(to!)}`).join("\n"));
  assert.equal(relocatedLines(box, "claude", "linux"), relocatedLines(box, "codex", "darwin"));
  assert.equal(relocatedLines(box, "claude", "darwin") + relocatedLines(box, "antigravity", "darwin") + relocatedLines(box, "codex", "linux"), "");

  // 中间一级是软链接，隐藏的登记的又正是那一级。
  const nested = confine.claudeConfinedSettings(await confine.withDiskSurvey({ writeRoot: at("bot"), protectedPaths: [at("dx/y")], hiddenPaths: [at(""), at("dx")] }), "darwin") as Claude;
  has(nested.sandbox.filesystem.allowRead, ["dx/y", "deep/x/y", "dx", "x"].map(at));
  has(nested.sandbox.filesystem.denyRead, [at("deep/x")]);
  assert.equal(nested.sandbox.filesystem.denyRead.includes(at("dx")), false, "链接自己要放行，拒的是它指着的地方");
  // 家目录在软链接后面。
  const moved = await confine.withDiskSurvey({ writeRoot: at("x/two"), protectedPaths: [], hiddenPaths: [at("")] });
  has((confine.claudeConfinedSettings(moved, "darwin") as Claude).permissions.allow, ["x/two", "real/two"].map((path) => `Read(/${at(path)}/**)`));
  const away = plannedHere(moved, "darwin").codex;
  assert.deepEqual([away.permissions.filesystem[at("real/two")], away.home], ["write", at("real/two")]);

  // 没有软链接的：跟登记的一字不差。
  const plain = confine.claudeConfinedSettings(await confine.withDiskSurvey({ writeRoot: at("bot"), protectedPaths: [at("vis")], hiddenPaths: [at(""), at("vis/psl")] }), "darwin") as Claude;
  assert.deepEqual(plain.permissions.allow.filter((rule) => rule.startsWith("Read")), ["bot", "vis"].map((path) => `Read(/${at(path)}/**)`));
  assert.deepEqual(plain.permissions.deny, [`Edit(/${at("vis")}/**)`, `Edit(/${at("vis/psl")}/**)`, `Read(/${at("vis/psl")}/**)`]);
  assert.deepEqual(plain.sandbox.filesystem, { denyRead: [at("").replace(/\/$/, ""), at("vis/psl")], allowRead: [at("bot"), at("vis")] });

  // 有一个隐藏的问不出来（盘断着）：哪个项目都不放行，也不写给执行器让它跟着卡住；没查过盘的一样只剩家目录。
  const { readLinks, surveyLinks } = await import("../src/executors/disk-survey.js");
  const input = { opens: ["/U/vis", "/opt/v"], hidden: ["/U", "/U/nas/secret-name", "/opt/v/in"], others: ["/U/bot"] };
  const line = (path: string, real: string | null = path) => ({ path, real, links: [] });
  const disk = readLinks(input, [line("/U/vis"), line("/opt/v"), line("/U"), line("/opt/v/in"), line("/U/bot")], "没回应");
  assert.deepEqual(disk.shut.map(({ path }) => path), input.opens);
  assert.ok(disk.shut[0]!.why.includes("/U/nas 下面") && !JSON.stringify(disk.shut).includes("secret-name"), "只说在哪一带，不把看不见的项目告诉 Bot");
  const cut = { writeRoot: "/U/bot", protectedPaths: input.opens, hiddenPaths: input.hidden };
  assert.deepEqual((confine.claudeConfinedSettings({ ...cut, disk }, "darwin") as Claude).sandbox.filesystem,
    { denyRead: ["/U", "/opt/v/in", "/U/vis", "/opt/v"], allowRead: ["/U/bot"] });
  assert.deepEqual((confine.claudeConfinedSettings(cut, "darwin") as Claude).sandbox.filesystem.allowRead, ["/U/bot"]);
  assert.deepEqual(readLinks({ ...input, hidden: ["/U"] }, [line("/U/vis"), line("/opt/v", null), line("/U")], "没回应").shut.map(({ path }) => path), ["/opt/v"], "只有自己问不出来的，关它一个");
  const began = Date.now();
  const late = await surveyLinks({ opens: [at("vis")], hidden: [], others: [] }, 1);
  assert.ok(Date.now() - began < 1500 && /秒没有回应/.test(late.shut[0]!.why), "到点就走，不等子进程");
}
