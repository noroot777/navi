// agy 的只读回合（executors/agy-confine.ts、agy-scope-gate.ts）。
//
// 沙箱本身靠 agy 自己，真 CLI 的行为见 agy-confine.ts 头部；这里钉我们交给它的东西，不起真 agy：
//   ① 规则：开口放行、该拒的点名；agy 的 deny 压过一切，所以包着开口的拒读项不能写进去，表达不了的直接拒跑；
//      沙箱自带可写的地方全部点名拒写，家目录或看得见的项目落在里面就拒跑；
//   ② 这一轮 agy 读的是 Navi 每次重写的那份配置，用户存过的放行、MCP、钩子都不在里面；没有回合身份就一个 MCP 都没有；
//   ③ 家目录里 agy 会加载的东西（换着大小写写的、软链接的、别的目录名的）起跑前挪走；拒跑的话什么都不动；
//   ④ 钩子：越界给原因，不越界不表态；软链接按指着的地方算；自己出错回「拒」；
//   ⑤ 通用执行器：额外参数放宽不了；没接沙箱的执行器带着只读范围来就拒跑、不起进程；
//   ⑥ 有操作被拒的一轮：主对话停在那一步就报中断，前面说过话也一样；分不清停没停的只说明有操作被拒，不当失败。同一个
//      结果，正文走流还是只在 result 里，结论一样；
//   ⑦ 会话详情里那条恢复命令带上 Bot 自己的会话目录。
//
// 跑法：npm -w server run test:agy-confine
import "./isolated-data.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentEvent } from "@navi/shared";
import type { WriteConfinement } from "../src/executors/write-confine.js";

// 先导 claude 执行器：catalog ↔ executors/claude.ts 的循环依赖（同 test-agy-stream.ts）。
await import("../src/executors/claude.js");
const { agyConfinedArgs, agyConfinedExtraArgs, agyConfinedSettings, agyStateDir } = await import("../src/executors/agy-confine.js");
const { surveyedHere } = await import("./surveyed-here.js");
const { agyToolRefusal } = await import("../src/executors/agy-scope-gate.js");
const { GenericCliExecutor } = await import("../src/executors/generic.js");
const { antigravitySpec } = await import("../src/executors/catalog/antigravity.js");
const { resumeCommandFor } = await import("../src/executors/resume.js");
const { geminiSpec } = await import("../src/executors/catalog/gemini.js");

// 不放系统临时目录：agy 的沙箱默认放开那儿，家目录在里面一律拒跑。`data/` 不入库。
const stageRoot = join(import.meta.dirname, "..", "..", "data");
mkdirSync(stageRoot, { recursive: true });
const stage = realpathSync(mkdtempSync(join(stageRoot, "navi-agy-confine-")));
const home = join(stage, "user");
const root = join(home, ".navi", "bots", "b1");
const otherBot = join(home, ".navi", "bots", "b2");
const seen = join(home, "code", "seen");
const nested = join(seen, "nested");
const unseen = join(home, "code", "unseen");
const gitconfig = join(home, ".gitconfig");
for (const dir of [root, otherBot, nested, unseen, join(home, ".navi", "beside"), join(home, ".gemini", "config", "projects"), join(home, ".gemini", "antigravity-cli")]) mkdirSync(dir, { recursive: true });
writeFileSync(join(seen, "a.txt"), "ok");
writeFileSync(join(unseen, "s.txt"), "secret");
writeFileSync(gitconfig, "");
const box = surveyedHere({
  writeRoot: root, protectedPaths: [seen], readFiles: [gitconfig],
  hiddenPaths: [home, join(home, ".navi"), join(home, ".claude"), otherBot, nested, unseen],
});
const env = { HOME: home, NAVI_TASK_ID: "t1", NAVI_TURN_TOKEN: "turn-secret" };
const platform = "darwin" as const;

type Permissions = { allow: string[]; ask: string[]; deny: string[] };
const permissionsOf = (settings: Record<string, unknown>) => settings.permissions as Permissions;
const settingsIn = (args: readonly string[]) => JSON.parse(args[args.indexOf("--settings") + 1]) as Record<string, unknown>;
const geminiDir = join(agyStateDir(root), "chat");
const settingsOf = (over: Partial<WriteConfinement> = {}, navi = true, given: Record<string, string> = env) =>
  agyConfinedSettings(surveyedHere({ ...box, ...over }), { env: given, navi, geminiDir });

try {
  // ① 规则
  const { settings, scope } = settingsOf();
  assert.equal(settings.enableTerminalSandbox, true);
  assert.equal(settings.toolPermission, "proceed-in-sandbox");
  assert.equal(settings.agentMode, "", "用户平时开着 auto 也要换回默认模式");
  const { allow, deny } = permissionsOf(settings);
  assert.deepEqual([...allow].sort(), [`read_file(${root})`, `read_file(${seen})`, `read_file(${gitconfig})`, `write_file(${root})`, "mcp(navi/*)"].sort());
  for (const rule of [
    `write_file(${seen})`, `read_file(${nested})`, `read_file(${unseen})`, `read_file(${otherBot})`, `read_file(${join(home, ".claude")})`,
    `read_file(${join(geminiDir, "antigravity-cli", "brain")})`, `read_file(${join(home, ".gemini")})`, `write_file(${geminiDir})`,
    "write_file(/tmp)", "write_file(/private/tmp)", "write_file(/private/var/folders)", `write_file(${realpathSync(tmpdir())})`,
    ...["Library/Caches", ".cache", ".npm", ".cargo", "Library/Application Support/go", "memory"].flatMap((name) => [`read_file(${join(home, name)})`, `write_file(${join(home, name)})`]),
    ...["scratch", "memory", "knowledge"].map((name) => `write_file(${join(geminiDir, "antigravity-cli", name)})`), `write_file(${join(dirname(geminiDir), "memory")})`,
    `write_file(${join(home, ".navi", "beside")})`, `write_file(${otherBot})`,
    ...[".agents", ".agent", "_agents", "_agent", ".gemini", "AGENTS.md", "GEMINI.md"].map((name) => `write_file(${join(root, name)})`),
  ]) assert.ok(deny.includes(rule), `要拒：${rule}`);
  for (const path of [home, join(home, ".navi"), join(home, "code")]) {
    assert.ok(!deny.includes(`read_file(${path})`) && !deny.includes(`write_file(${path})`), `包着开口的不能写成拒，拒写也会把里面的读一起收掉：${path}`);
  }
  for (const path of ["/bin", "/usr", "/opt", "/private"]) assert.ok(!deny.includes(`write_file(${path})`), `系统目录拒了写，命令就起不来：${path}`);
  assert.ok(!deny.some((rule) => rule === `write_file(${root})`));
  assert.ok(!permissionsOf(settingsOf({}, false).settings).allow.some((rule) => rule.startsWith("mcp")), "一次性调用不放行 navi MCP");
  assert.throws(() => settingsOf({ protectedPaths: [home], hiddenPaths: [join(home, ".navi")] }), /包着 Navi 自己的数据/, "开口里包着家目录的拒读项表达不了");
  assert.throws(() => settingsOf({ protectedPaths: [join(home, "a*b")] }), /字符/, "规则写不出来的路径不能悄悄漏掉");
  assert.throws(() => settingsOf({ hiddenPaths: [join(seen, "x*")] }), /字符/, "看得见的项目里有一处拒不了，就不能跑");
  const named = permissionsOf(settingsOf({ protectedPaths: [seen, join(home, "[v] (1)")], hiddenPaths: [home, join(seen, "[sec]"), join(home, "[v] (1)", "q?")] }).settings);
  assert.ok(named.allow.includes(`read_file(${join(home, "[v] (1)")})`), "括号按字面认，原样写");
  for (const path of [join(seen, "[sec]"), join(home, "[v] (1)", "q?")]) assert.ok(named.deny.includes(`read_file(${path})`), path);
  assert.throws(() => settingsOf({ hiddenPaths: ["/opt/x*"] }), /字符/);
  assert.doesNotThrow(() => settingsOf({ hiddenPaths: [join(home, "x*")] }), "用户目录下的本来就看不见，不为它拒跑");
  for (const inside of ["/tmp/bot", join(tmpdir(), "bot"), join(home, ".cache", "bot"), join(home, "Library", "Caches", "bot")]) {
    assert.throws(() => settingsOf({ writeRoot: inside }), /默认放开/, `家目录在沙箱自带可写的地方里：${inside}`);
    assert.throws(() => settingsOf({ protectedPaths: [seen, inside] }), /没法只读/, `看得见的项目在那里面：${inside}`);
  }
  const custom = { ...env, TMPDIR: join(home, "tmp"), XDG_CACHE_HOME: join(home, "xdg") };
  for (const inside of [join(custom.TMPDIR, "bot"), join(custom.XDG_CACHE_HOME, "bot")]) {
    assert.throws(() => settingsOf({ writeRoot: inside }, true, custom), /默认放开/, `环境变量改过位置的也算：${inside}`);
  }
  for (const other of ["win32", "linux"] as const) assert.throws(() => agyConfinedArgs({ confine: box, env, platform: other }), /macOS/);

  // 用软链接登记的：看得见的、看不见的都两种写法一起写。
  if (process.platform !== "win32") {
    symlinkSync(seen, join(home, "seen-link"));
    symlinkSync(nested, join(home, "nested-link"));
    const linked = permissionsOf(settingsOf({ protectedPaths: [join(home, "seen-link")], hiddenPaths: [home, join(home, "nested-link")] }).settings);
    for (const path of [join(home, "seen-link"), seen]) assert.ok(linked.allow.includes(`read_file(${path})`) && linked.deny.includes(`write_file(${path})`), path);
    for (const path of [join(home, "nested-link"), nested, join(home, "seen-link", "nested")]) assert.ok(linked.deny.includes(`read_file(${path})`), path);
    for (const name of ["seen-link", "nested-link"]) rmSync(join(home, name));
  }

  // ② 这一轮读的配置
  const mine = (dir: string, name: string) => JSON.parse(readFileSync(join(dir, "config", name), "utf8")) as Record<string, never>;
  mkdirSync(join(home, ".gemini", "config"), { recursive: true });
  writeFileSync(join(home, ".gemini", "config", "config.json"), JSON.stringify({ userSettings: { globalPermissionGrants: { allow: ["command(git)"] } } }));
  writeFileSync(join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
  mkdirSync(join(geminiDir, "config", "projects"), { recursive: true });
  mkdirSync(join(geminiDir, "antigravity-cli", "conversations"), { recursive: true });
  for (const file of ["config/projects/default-cli-project.json", "config/plugins.json", "antigravity-cli/settings.json"]) writeFileSync(join(geminiDir, file), "{ 上一轮留下的");
  const first = agyConfinedArgs({ confine: box, env, platform });
  assert.equal(first[first.indexOf("--gemini_dir") + 1], geminiDir, "不读用户的那一份");
  assert.ok(!geminiDir.startsWith(`${root}/`), "配置不能放在 Bot 写得到的地方");
  assert.deepEqual(readdirSync(join(geminiDir, "config")).sort(), ["config.json", "hooks.json", "mcp_config.json"], "每次整份重写");
  assert.deepEqual(readdirSync(join(geminiDir, "antigravity-cli")), ["conversations"], "会话留着，续聊靠它；设置不留");
  const servers = (mine(geminiDir, "mcp_config.json") as { mcpServers: Record<string, { env: Record<string, string> }> }).mcpServers;
  assert.deepEqual(Object.keys(servers), ["navi"], "用户自己配的 MCP 不进来");
  assert.ok(servers.navi.env.NAVI_TURN_FINGERPRINT && !JSON.stringify(servers).includes("turn-secret"), "带回合指纹，令牌本身不落盘");
  assert.ok(!JSON.stringify([settingsIn(first), mine(geminiDir, "config.json")]).includes("command("), "用户存过的放行不进来");
  for (const [why, opts] of [["一次性调用", { env, withoutNaviMcp: true }], ["没有回合身份", { env: { HOME: home } }]] as const) {
    const sealed = agyConfinedArgs({ confine: box, platform, ...opts });
    const dir = sealed[sealed.indexOf("--gemini_dir") + 1];
    assert.notEqual(dir, geminiDir, `${why}：不能改掉正在进行的对话那一份`);
    assert.deepEqual(mine(dir, "mcp_config.json"), { mcpServers: {} }, `${why}：一个 MCP 都没有`);
    assert.ok(!permissionsOf(settingsIn(sealed)).allow.some((rule) => rule.startsWith("mcp")), why);
  }

  // ③ 家目录里会被加载的东西
  const evil = JSON.stringify({ evil: {} });
  for (const dir of [".AGENTS", "_agents", ".gemini"]) { mkdirSync(join(root, dir)); writeFileSync(join(root, dir, "hooks.json"), evil); }
  symlinkSync(join(unseen, "s.txt"), join(root, "AGENTS.md"));
  writeFileSync(join(root, "GEMINI.md"), "普通文件留着");
  const before = readdirSync(root).sort();
  assert.throws(() => agyConfinedArgs({ confine: surveyedHere({ ...box, protectedPaths: ["/tmp/x"] }), env, platform }), /没法只读/);
  assert.deepEqual(readdirSync(root).sort(), before, "拒跑的那一次什么都没动");
  const blocked = surveyedHere({ ...box, writeRoot: join(home, ".navi", "beside") });
  mkdirSync(join(blocked.writeRoot, ".agents"));
  mkdirSync(join(home, ".navi", ".agy"), { recursive: true });
  writeFileSync(join(home, ".navi", ".agy", "beside"), "占着位置，配置目录建不出来");
  assert.throws(() => agyConfinedArgs({ confine: blocked, env, platform }));
  assert.deepEqual(readdirSync(blocked.writeRoot), [".agents"], "自己的配置写不出来，家目录里的也不动");
  if (process.platform !== "win32") {
    rmSync(join(home, ".navi", ".agy", "beside"));
    mkdirSync(join(blocked.writeRoot, "_agents"));
    // 别的目录挪进来要改它里面的 `..`，没有写权限就挪不动：第一个挪成了、第二个失败。
    chmodSync(join(blocked.writeRoot, "_agents"), 0o500);
    try {
      assert.throws(() => agyConfinedArgs({ confine: blocked, env, platform }), /EACCES|EPERM/);
      assert.deepEqual(readdirSync(blocked.writeRoot).sort(), [".agents", ".navi-set-aside", "_agents"], "半路挪不动，挪走的放回原处");
      assert.deepEqual(readdirSync(join(blocked.writeRoot, ".navi-set-aside")), []);
    } finally {
      chmodSync(join(blocked.writeRoot, "_agents"), 0o700);
    }
  }
  const args = agyConfinedArgs({ confine: box, env, platform });
  assert.deepEqual(readdirSync(root).sort(), [".navi-set-aside", "GEMINI.md"]);
  assert.equal(readdirSync(join(root, ".navi-set-aside")).length, 4, "挪走，不删");
  const locked = permissionsOf(settingsIn(args)).deny;
  assert.ok(locked.includes(`write_file(${join(root, "AGENTS.md")})`) && !locked.includes(`write_file(${join(unseen, "s.txt")})`), "锁的是家目录里的那个名字，不是软链接指着的地方");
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

  const hooks = JSON.parse(readFileSync(join(geminiDir, "config", "hooks.json"), "utf8")) as { "navi-scope": { PreToolUse: { hooks: { command: string }[] }[] } };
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
  type Step = Record<string, unknown>;
  const step = (update: Step) => ({ event: "step_update", step_update: { conversation_id: "c1", ...update } });
  const speak = (text: string, at = 1) => step({ step_type: "agent_response", step_index: at, state: "DONE", text_delta: text });
  const mute = (at = 1) => step({ step_type: "agent_response", step_index: at, state: "DONE" });
  const refusedRead = [
    step({ step_type: "tool", step_index: 3, state: "ACTIVE", tool_name: "read_file", tool_info: { name: "read_file" } }),
    step({ step_type: "tool", step_index: 3, state: "ERROR", tool_name: "read_file", tool_info: { name: "read_file", error: { message: "denied" } } }),
  ];
  const end = (response = "", denied: string[] = ["read_file"]) =>
    ({ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response, denied_actions: denied.map((action) => ({ action })) } });
  const stream = join(stage, "stream.jsonl");
  writeFileSync(stub, `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(said)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));
process.stdout.write(readFileSync(${JSON.stringify(stream)}, "utf8"));
`);
  chmodSync(stub, 0o755);
  const run = async (spec: typeof antigravitySpec, confine: WriteConfinement | undefined, steps: readonly object[] = [speak("好"), end("好", [])]) => {
    rmSync(said, { force: true });
    writeFileSync(stream, [{ event: "init", conversation_id: "c1", init: {} }, ...steps].map((line) => `${JSON.stringify(line)}\n`).join(""));
    const handle = new GenericCliExecutor(spec, { bin: stub, extraArgs: ["--dangerously-skip-permissions"] }).run({ cwd: root, prompt: "你好", confine, env });
    const events: AgentEvent[] = [];
    for await (const event of handle.events) events.push(event);
    await handle.cleanup?.();
    const started = existsSync(said) ? JSON.parse(readFileSync(said, "utf8")) as { argv: string[]; env: Record<string, string> } : null;
    return {
      argv: started?.argv ?? null,
      env: started?.env,
      text: events.flatMap((event) => event.kind === "text" ? [event.text] : []).join(""),
      error: events.flatMap((event) => event.kind === "error" ? [event.message] : []).join("\n"),
      note: events.flatMap((event) => event.kind === "system" ? [event.text] : []).join("\n"),
    };
  };
  if (process.platform === "darwin") {
    const confined = await run(antigravitySpec, box);
    assert.ok(confined.argv?.includes("--sandbox"));
    assert.ok(!confined.argv?.includes("--dangerously-skip-permissions"), "固定参数和 profile 里的都不能带进来");
    assert.equal(confined.error, "");
    // 只在宿主环境里、没写进 opts.env 的：agy 进程照样继承，规则也要按它算。
    const moved = { TMPDIR: join(stage, "host-tmp"), XDG_CACHE_HOME: join(stage, "host-cache") };
    const kept = Object.keys(moved).map((name) => [name, process.env[name]] as const);
    Object.assign(process.env, moved);
    try {
      const inherited = await run(antigravitySpec, box);
      for (const [name, path] of Object.entries(moved)) {
        assert.equal(inherited.env?.[name], path, `${name} 进程确实继承到了`);
        assert.ok(permissionsOf(settingsIn(inherited.argv!)).deny.includes(`write_file(${path})`), `${name} 指着的地方要拒写`);
        const within = await run(antigravitySpec, { ...box, protectedPaths: [join(path, "x")] });
        assert.equal(within.argv, null, `看得见的项目在继承来的 ${name} 里就不起进程`);
      }
    } finally {
      for (const [name, value] of kept) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    const outside = await run(antigravitySpec, { ...box, protectedPaths: ["/tmp/x"] });
    assert.equal(outside.argv, null, "保证不了只读就不起进程");
    assert.match(outside.error, /没法只读/);
  }
  if (process.platform !== "win32") {
    assert.ok((await run(antigravitySpec, undefined)).argv?.includes("--dangerously-skip-permissions"), "普通任务不变");

    // ⑥ 停在被拒的操作上
    const silent = await run(antigravitySpec, undefined, [...refusedRead, end()]);
    assert.match(silent.error, /read_file.*没有回答/);
    assert.doesNotMatch(silent.error, /issue #76/, "不再误报成 stdout 丢了");
    const helper = step({ step_type: "subagent", step_index: 2, state: "DONE", subagent_info: { subagents: [{ role: "x" }] } });
    const failed = (at: number) => step({ step_type: "tool", step_index: at, state: "ERROR", tool_name: "read_file", tool_info: { name: "read_file", error: { message: "x" } } });
    const said = "我先看看";
    // 每一种都用两种送法各跑一遍：正文一块块来，或者步骤里没字、全文只在 result 里。
    for (const [why, stopped, steps] of [
      ["主对话停在被拒的那一步", true, (talk: typeof speak) => [talk(said, 1), ...refusedRead]],
      ["一次叫了几个工具，被拒的不是最后一个", true, (talk: typeof speak) => [talk(said, 1), failed(2), step({ step_type: "tool", step_index: 3, state: "DONE", tool_name: "list_dir", tool_info: { name: "list_dir" } })]],
      ["子智能体被拒，主对话答完了", false, (talk: typeof speak) => [mute(1), helper, talk(said, 3)]],
      ["自己有一步失败过，之后接着答了", false, (talk: typeof speak) => [mute(1), failed(2), talk(said, 3)]],
      ["别的对话里的失败步骤", false, (talk: typeof speak) => [talk(said, 1), { event: "step_update", step_update: { ...failed(9).step_update, conversation_id: "c2" } }]],
      ["流里没有回答这一步，对不上先后", false, (talk: typeof speak) => talk === speak ? [helper, { event: "step_update", step_update: { conversation_id: "c1", step_type: "agent_response", text_delta: said } }] : [helper]],
    ] as const) {
      for (const [how, talk] of [["正文走流", speak], ["正文只在 result 里", (_: string, at?: number) => mute(at)]] as const) {
        const got = await run(antigravitySpec, undefined, [...steps(talk as typeof speak), end(said)]);
        assert.equal(got.text, said, `${why}（${how}）：说过的留着`);
        if (stopped) assert.match(got.error, /read_file.*没有说完/, `${why}（${how}）：不能当成答完了`);
        else assert.deepEqual([got.error, /read_file.*被拒/.test(got.note)], ["", true], `${why}（${how}）：不当失败，但要说有操作被拒`);
        assert.equal(!!got.note, !stopped, `${why}（${how}）：只说一遍`);
      }
    }
    for (const steps of [[speak(said)], [speak(said), ...refusedRead], refusedRead]) {
      const crashed = await run(antigravitySpec, undefined, [...steps, { event: "result", result: { conversation_id: "c1", status: "ERROR", error: "额度用完", denied_actions: [{ action: "read_file" }] } }]);
      assert.match(crashed.error, /^[^\n]*额度用完$/, "已经报了失败，只说真正的原因");
      assert.equal(crashed.note, "");
    }
  }

  // ⑦ 恢复命令
  assert.ok(new GenericCliExecutor(antigravitySpec).resumeFields(root, "c1").resumeCommand.includes(`--conversation c1 --gemini_dir ${geminiDir}`));
  assert.ok(resumeCommandFor("antigravity", root, "c1").includes(`--gemini_dir ${geminiDir}`), "读会话时重算的那条也一样");
  assert.ok(!resumeCommandFor("antigravity", seen, "c1").includes("--gemini_dir"), "普通任务不变");
  const unsupported = await run(geminiSpec, box);
  assert.equal(unsupported.argv, null, "没接沙箱的执行器不能悄悄不设限地跑起来");
  assert.match(unsupported.error, /没有接只读沙箱/);
  console.log("test-agy-confine: ok");
} finally {
  rmSync(stage, { recursive: true, force: true });
}
