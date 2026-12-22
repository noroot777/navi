// agy 的只读回合（executors/agy-confine.ts、agy-scope-gate.ts）。
//
// 沙箱本身靠 agy 自己，真 CLI 的行为见 agy-confine.ts 头部；这里钉我们交给它的东西，不起真 agy：
//   ① 规则：开口放行、该拒的点名；agy 的 deny 压过一切，所以包着开口的拒读项不能写进去，表达不了的直接拒跑；
//   ② 用户在 agy 里存过的放行能放宽范围的（尤其 `command(...)`：命令直接出沙箱）一律拒跑，读不懂的配置也拒跑；
//   ③ 家目录里 agy 会加载的东西（换着大小写写的、软链接的、别的目录名的）起跑前挪走，只剩 Navi 的钩子；
//   ④ 钩子：越界给原因，不越界不表态；软链接按指着的地方算；自己出错回「拒」；
//   ⑤ 通用执行器：额外参数放宽不了；没接沙箱的执行器带着只读范围来就拒跑、不起进程；
//   ⑥ 被 agy 拒掉而整轮没回答时，说清是哪件事。
//
// 跑法：npm -w server run test:agy-confine
import "./isolated-data.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@navi/shared";
import type { WriteConfinement } from "../src/executors/write-confine.js";

// 先导 claude 执行器：catalog ↔ executors/claude.ts 的循环依赖（同 test-agy-stream.ts）。
await import("../src/executors/claude.js");
const { agyConfinedArgs, agyConfinedExtraArgs, agyConfinedSettings, wideningGrants } = await import("../src/executors/agy-confine.js");
const { agyToolRefusal } = await import("../src/executors/agy-scope-gate.js");
const { GenericCliExecutor } = await import("../src/executors/generic.js");
const { antigravitySpec } = await import("../src/executors/catalog/antigravity.js");
const { geminiSpec } = await import("../src/executors/catalog/gemini.js");

const stage = realpathSync(mkdtempSync(join(tmpdir(), "navi-agy-confine-")));
const home = join(stage, "user");
const root = join(home, ".navi", "bots", "b1");
const otherBot = join(home, ".navi", "bots", "b2");
const seen = join(home, "code", "seen");
const nested = join(seen, "nested");
const unseen = join(home, "code", "unseen");
const gitconfig = join(home, ".gitconfig");
for (const dir of [root, otherBot, nested, unseen, join(home, ".gemini", "config", "projects"), join(home, ".gemini", "antigravity-cli")]) mkdirSync(dir, { recursive: true });
writeFileSync(join(seen, "a.txt"), "ok");
writeFileSync(join(unseen, "s.txt"), "secret");
writeFileSync(gitconfig, "");
const box: WriteConfinement = {
  writeRoot: root, protectedPaths: [seen], readFiles: [gitconfig],
  hiddenPaths: [home, join(home, ".navi"), join(home, ".claude"), otherBot, nested, unseen],
};
const env = { HOME: home };
const platform = "darwin" as const;

type Permissions = { allow: string[]; ask: string[]; deny: string[] };
const permissionsOf = (settings: Record<string, unknown>) => settings.permissions as Permissions;
const settingsIn = (args: readonly string[]) => JSON.parse(args[args.indexOf("--settings") + 1]) as Record<string, unknown>;
const config = join(home, ".gemini", "config", "config.json");
const grant = (...allow: string[]) => writeFileSync(config, JSON.stringify({ userSettings: { globalPermissionGrants: { allow } } }));

try {
  // ① 规则
  const { settings, scope } = agyConfinedSettings(box, home, true);
  assert.equal(settings.enableTerminalSandbox, true);
  assert.equal(settings.toolPermission, "proceed-in-sandbox");
  assert.equal(settings.agentMode, "", "用户平时开着 auto 也要换回默认模式");
  const { allow, deny } = permissionsOf(settings);
  assert.deepEqual([...allow].sort(), [`read_file(${root})`, `read_file(${seen})`, `read_file(${gitconfig})`, `write_file(${root})`, "mcp(navi/*)"].sort());
  for (const rule of [
    `write_file(${seen})`, `read_file(${nested})`, `read_file(${unseen})`, `read_file(${otherBot})`, `read_file(${join(home, ".claude")})`,
    `read_file(${join(home, ".gemini", "antigravity-cli", "brain")})`, `read_file(${join(home, "Library", "Caches")})`, "write_file(/tmp)",
    ...[".agents", ".agent", "_agents", "_agent", ".gemini", "AGENTS.md", "GEMINI.md"].map((name) => `write_file(${join(root, name)})`),
  ]) assert.ok(deny.includes(rule), `要拒：${rule}`);
  for (const path of [home, join(home, ".navi")]) assert.ok(!deny.includes(`read_file(${path})`), `包着开口的不能写成拒，会把开口一起压死：${path}`);
  assert.ok(!deny.some((rule) => rule === `write_file(${root})`));
  assert.ok(!permissionsOf(agyConfinedSettings(box, home, false).settings).allow.some((rule) => rule.startsWith("mcp")), "一次性调用不放行 navi MCP");
  assert.throws(() => agyConfinedSettings({ ...box, protectedPaths: [home], hiddenPaths: [join(home, ".navi")] }, home, true), /包着 Navi 自己的数据/, "开口里包着家目录的拒读项表达不了");
  assert.throws(() => agyConfinedSettings({ ...box, protectedPaths: [join(home, "a(b)")] }, home, true), /字符/, "规则写不出来的路径不能悄悄漏掉");
  assert.throws(() => agyConfinedSettings({ ...box, hiddenPaths: ["/opt/x*"] }, home, true), /字符/);
  assert.doesNotThrow(() => agyConfinedSettings({ ...box, hiddenPaths: [join(home, "x*")] }, home, true), "用户目录下的本来就看不见，不为它拒跑");
  assert.throws(() => agyConfinedArgs({ confine: box, env, platform: "win32" }), /Windows/);

  // ② 用户存过的放行
  assert.deepEqual(wideningGrants(home, scope), [], "没有配置文件就没有放行");
  grant("mcp(navi/get_task)", `read_file(${seen}/a.txt)`, `write_file(${root}/x)`);
  assert.deepEqual(wideningGrants(home, scope), [], "没越出范围的不算");
  const wide = ["command(git)", "read_file(*)", `read_file(${unseen})`, `write_file(${seen})`, "read_file(src)", "read_url(example.com)", "unsandboxed(ls)"];
  grant(...wide);
  assert.deepEqual(wideningGrants(home, scope), wide);
  assert.throws(() => agyConfinedArgs({ confine: box, env, platform }), /command\(git\)/, "报错里点出是哪几条");
  grant();
  writeFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ permissions: { allow: ["command(npm)"] } }));
  assert.deepEqual(wideningGrants(home, scope), ["command(npm)"]);
  rmSync(join(home, ".gemini", "antigravity-cli", "settings.json"));
  const project = (name: string, folder: string, rule: string) => writeFileSync(join(home, ".gemini", "config", "projects", name),
    JSON.stringify({ projectResources: { resources: [{ gitFolder: { folderUri: `file://${folder}` } }] }, permissionGrants: { permissionGrants: { allow: [rule] } } }));
  project("holds.json", join(home, ".navi"), "command(a)");
  project("elsewhere.json", unseen, "command(b)");
  project("default-cli-project.json", unseen, "command(c)");
  assert.deepEqual(wideningGrants(home, scope).sort(), ["command(a)", "command(c)"], "默认项目、包着家目录的项目算；别的项目不算");
  for (const name of readdirSync(join(home, ".gemini", "config", "projects"))) rmSync(join(home, ".gemini", "config", "projects", name));
  writeFileSync(config, "{ 坏的");
  assert.throws(() => agyConfinedArgs({ confine: box, env, platform }), /读不懂/, "说不清放行了什么就不起");
  grant();

  // ③ 家目录里会被加载的东西
  const evil = JSON.stringify({ evil: {} });
  for (const dir of [".AGENTS", "_agents", ".gemini"]) { mkdirSync(join(root, dir)); writeFileSync(join(root, dir, "hooks.json"), evil); }
  symlinkSync(join(unseen, "s.txt"), join(root, "AGENTS.md"));
  writeFileSync(join(root, "GEMINI.md"), "普通文件留着");
  const args = agyConfinedArgs({ confine: box, env, platform });
  assert.deepEqual(readdirSync(root).sort(), [".agents", ".navi-set-aside", "GEMINI.md"]);
  assert.equal(readdirSync(join(root, ".navi-set-aside")).length, 4, "挪走，不删");
  assert.deepEqual(readdirSync(join(root, ".agents")), ["hooks.json"]);
  assert.ok(!permissionsOf(settingsIn(args)).deny.includes(`write_file(${join(unseen, "s.txt")})`), "先挪走再拼规则，软链接指着的地方不进名单");
  agyConfinedArgs({ confine: box, env, platform });
  assert.equal(readdirSync(join(root, ".navi-set-aside")).length, 4, "自己那份钩子不会被当成多出来的");
  writeFileSync(join(root, ".agents", "mcp_config.json"), "{}");
  agyConfinedArgs({ confine: box, env, platform });
  assert.deepEqual(readdirSync(join(root, ".agents")), ["hooks.json"], "混进来别的就整份换掉");
  assert.ok(args.includes("--sandbox") && args.includes("--no-server") && !args.includes("--dangerously-skip-permissions"));

  // ④ 钩子
  symlinkSync(join(unseen, "s.txt"), join(root, "link.txt"));
  const refused = (name: string, input: Record<string, unknown>, over = {}) => agyToolRefusal({ ...scope, ...over }, { name, args: input }, root) !== null;
  for (const [name, input] of [
    ["read_file", { Path: join(seen, "a.txt") }], ["read_file", { Path: gitconfig }], ["read_file", { Path: "notes.md" }],
    ["write_file", { Path: join(root, "new", "deep.md") }], ["edit_file", { Path: join(root, "a.md") }],
    ["run_command", { CommandLine: "ls", BypassSandbox: false }], ["call_mcp_tool", { ServerName: "navi", ToolName: "remember" }],
    ["mcp_navi_remember", {}], ["search_web", { query: "x" }],
  ] as const) assert.equal(refused(name, input), false, `不该拦：${name} ${JSON.stringify(input)}`);
  for (const [name, input] of [
    ["read_file", { Path: join(unseen, "s.txt") }], ["read_file", { Path: join(nested, "x") }], ["read_file", { Path: join(root, "link.txt") }],
    ["read_file", { Path: `${seen}/../unseen/s.txt` }], ["read_file", { Path: `${seen}-other/x` }],
    ["write_file", { Path: join(seen, "a.txt") }], ["edit_file", { Path: join(root, ".agents", "hooks.json") }], ["write_file", { Path: join(root, "AGENTS.md") }],
    ["run_command", { CommandLine: "ls", BypassSandbox: true }], ["call_mcp_tool", { ServerName: "other", ToolName: "x" }],
    ["mcp_navigator_go", {}], ["browser_input", {}], ["read_url_content", {}],
  ] as const) assert.equal(refused(name, input), true, `该拦：${name} ${JSON.stringify(input)}`);
  assert.equal(refused("call_mcp_tool", { ServerName: "navi", ToolName: "x" }, { navi: false }), true, "一次性调用连 navi 也不给");

  const hooks = JSON.parse(readFileSync(join(root, ".agents", "hooks.json"), "utf8")) as { "navi-scope": { PreToolUse: { hooks: { command: string }[] }[] } };
  const command = hooks["navi-scope"].PreToolUse[0].hooks[0].command;
  const runHook = (input: string) => {
    const done = spawnSync("sh", ["-c", command], { input, encoding: "utf8", cwd: join(import.meta.dirname, "..") });
    assert.equal(done.status, 0, done.stderr);
    return JSON.parse(done.stdout) as { decision?: string; reason?: string };
  };
  assert.deepEqual(runHook(JSON.stringify({ toolCall: { name: "read_file", args: { Path: join(seen, "a.txt") } }, cwd: root })), {}, "不表态，不替 agy 放行");
  const no = runHook(JSON.stringify({ toolCall: { name: "write_file", args: { Path: join(seen, "a.txt") } }, cwd: root }));
  assert.equal(no.decision, "deny");
  assert.match(no.reason ?? "", /dispatch_task/, "告诉它该怎么办");
  assert.equal(runHook("不是 JSON").decision, "deny", "自己出错也要回拒：agy 把崩掉的钩子当成没说话");

  // ⑤ 通用执行器
  assert.deepEqual(agyConfinedExtraArgs([
    "--dangerously-skip-permissions", "--mode", "auto", "-mode=auto", "--settings", "{}", "--add-dir", "/", "--project=x", "--sandbox=false", "--remote-agent",
    "--effort", "high", "--print-timeout=10m",
  ]), ["--effort", "high", "--print-timeout=10m"]);
  const said = join(stage, "argv.json");
  const stub = join(stage, "agy-stub.mjs");
  const lines = [
    { event: "init", conversation_id: "c1", init: {} },
    { event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "", denied_actions: [{ action: "write_file", display_name: "Edit" }] } },
  ];
  writeFileSync(stub, `#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(said)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(${JSON.stringify(lines.map((line) => JSON.stringify(line)).join("\n") + "\n")});
`);
  chmodSync(stub, 0o755);
  const run = async (spec: typeof antigravitySpec, confine: WriteConfinement | undefined) => {
    rmSync(said, { force: true });
    const handle = new GenericCliExecutor(spec, { bin: stub, extraArgs: ["--dangerously-skip-permissions"] }).run({ cwd: root, prompt: "你好", confine, env });
    const events: AgentEvent[] = [];
    for await (const event of handle.events) events.push(event);
    await handle.cleanup?.();
    return {
      argv: existsSync(said) ? JSON.parse(readFileSync(said, "utf8")) as string[] : null,
      error: events.flatMap((event) => event.kind === "error" ? [event.message] : []).join("\n"),
    };
  };
  if (process.platform !== "win32") {
    const confined = await run(antigravitySpec, box);
    assert.ok(confined.argv?.includes("--sandbox"));
    assert.ok(!confined.argv?.includes("--dangerously-skip-permissions"), "固定参数和 profile 里的都不能带进来");
    assert.match(confined.error, /write_file/, "⑥ 说清是哪件事被拒了");
    assert.doesNotMatch(confined.error, /issue #76/, "不再误报成 stdout 丢了");
    grant("command(git)");
    const widened = await run(antigravitySpec, box);
    assert.equal(widened.argv, null, "放宽了就不起进程");
    assert.match(widened.error, /command\(git\)/);
    grant();
    assert.ok((await run(antigravitySpec, undefined)).argv?.includes("--dangerously-skip-permissions"), "普通任务不变");
  }
  const unsupported = await run(geminiSpec, box);
  assert.equal(unsupported.argv, null, "没接沙箱的执行器不能悄悄不设限地跑起来");
  assert.match(unsupported.error, /没有接只读沙箱/);
  console.log("test-agy-confine: ok");
} finally {
  rmSync(stage, { recursive: true, force: true });
}
