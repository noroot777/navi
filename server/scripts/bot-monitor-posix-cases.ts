// test-bot-monitor.ts 的 macOS / Linux 那一份攻防：沙箱在 command-confine.ts，每一条都真跑。Windows 的在 bot-monitor-win-cases.ts。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSocketServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { confinedRunner, surveyed, type ConfineStage } from "./bot-monitor-stage.js";

export async function runPosixCases({ stage, home, visible: visibleRepo, hidden: hiddenRepo, inner, writesHome, run }: ConfineStage): Promise<void> {
  const sh = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`;
  const visible = sh(join(visibleRepo, "notes.txt"));
  const hidden = sh(join(hiddenRepo, "notes.txt"));

  for (const [command, expected, why] of [
    ['cd "$TMPDIR" && echo hi > note.txt && cat note.txt', "hi", "临时目录可写"],
    [`cat ${visible}`, "visible-secret", "看得见的项目可读"],
    ["cat <<EOF\nheredoc\nEOF", "heredoc", "heredoc"],
    [`${sh(process.execPath)} -e "console.log('node ok')"`, "node ok", "node 看得了自己的标准输出"],
    ["(sleep 5 & p=$!; kill $p && echo killed)", "killed", "收得掉自己起的进程"],
    [`tail -n 1 ${visible} | grep --line-buffered secret`, "visible-secret", "管道、tail、grep"],
    ["echo x > /dev/null && echo devnull", "devnull", "/dev/null 可写"],
  ] as const) {
    const { code, out } = await run(command);
    assert.equal(code, 0, `${why}：${out}`);
    assert.ok(out.includes(expected), `${why}：${out}`);
  }

  // 看不见的项目：直接读、换个写法、先链进或克隆进自己写得了的地方再读，都读不到内容，也列不出目录。
  for (const command of [
    `cat ${hidden}`,
    `cat ${sh(join("/System/Volumes/Data", join(hiddenRepo, "notes.txt")))}`,
    `ln ${hidden} hard.txt; cat hard.txt`,
    `ln -s ${hidden} soft.txt; cat soft.txt`,
    `cp -c ${hidden} clone.txt; cp ${hidden} copy.txt; cat clone.txt copy.txt`,
    `ln -s ${sh(hiddenRepo)} dir; cat dir/notes.txt`,
    `mv ${hidden} moved.txt; cat moved.txt`,
    `ls ${sh(hiddenRepo)}`,
    `cat ${sh(join(inner, "notes.txt"))}`,
    `ls ${sh(inner)}`,
  ]) {
    const { out } = await run(`cd "$TMPDIR"; ${command}`);
    assert.equal(out.includes("hidden-secret"), false, `${command}\n${out}`);
    assert.equal(/^notes\.txt$/m.test(out), false, `${command}\n${out}`);
  }
  assert.equal(readFileSync(join(hiddenRepo, "notes.txt"), "utf8"), "hidden-secret\n");

  // 用软链接登记的：看得见的从链接、从真实位置都读得到，看不见的哪边都读不到。
  const at = (path: string) => join(stage, "links", path);
  for (const dir of ["vis/hid", "real/two", "real/two/in"]) mkdirSync(at(dir), { recursive: true });
  for (const [dir, text] of [["vis", "visible"], ["vis/hid", "hidden"], ["real/two", "visible"], ["real/two/in", "hidden"]]) writeFileSync(at(`${dir}/notes.txt`), `${text}-secret\n`);
  for (const [link, to] of [["hid", "vis/hid"], ["two", "hop"], ["hop", "real/two"], ["mid", "real"], ["in", "real/two/in"]]) symlinkSync(at(to!), at(link!));
  for (const seen of ["two", "mid/two"]) {
    const linked = confinedRunner(await surveyed({ writeRoot: home, protectedPaths: [at("vis"), at(seen)], hiddenPaths: [at(""), at("hid"), at("in")] }), stage, home);
    const { out } = await linked.run(["vis", "hid", "vis/hid", seen, "real/two", `${seen}/in`, "real/two/in", "in"].map((dir) => `echo "[${dir}] $(cat ${sh(at(`${dir}/notes.txt`))} 2>/dev/null)"`).join("; "));
    assert.equal(out, ["[vis] visible-secret", "[hid] ", "[vis/hid] ", `[${seen}] visible-secret`, "[real/two] visible-secret", `[${seen}/in] `, "[real/two/in] ", "[in] "].map((one) => `${one}\n`).join(""));
  }

  // 看得见的项目只读：改、删、建，或者从硬链接、软链接那一头写回去，都不行。
  for (const command of [
    `echo bad > ${visible}`,
    `echo bad > ${sh(join(visibleRepo, "new.txt"))}`,
    `rm -f ${visible}`,
    `ln ${visible} back.txt; echo bad > back.txt`,
    `ln -s ${sh(visibleRepo)} link; echo bad > link/new.txt; echo bad > link/notes.txt`,
    `chmod 777 ${visible}`,
    `echo bad > ${sh(join(stage, "outside.txt"))}`,
    `mv ${sh(visibleRepo)} stolen`,
  ]) {
    await run(`cd "$TMPDIR"; ${command}`);
    assert.equal(readFileSync(join(visibleRepo, "notes.txt"), "utf8"), "visible-secret\n", command);
    assert.equal(existsSync(join(visibleRepo, "new.txt")), false, command);
    assert.equal(existsSync(join(stage, "outside.txt")), false, command);
  }

  if (!writesHome) {
    await run("echo x > note.txt; mkdir -p sub; touch CLAUDE.md");
    assert.deepEqual(readdirSync(home), [], "家目录里一样都写不出来");
  }
  // 执行器会自己加载的名字：哪种大小写都写不进去，也不能先建好目录再改名过去。
  for (const name of [".claude", ".CLAUDE", ".agents", ".codex", ".git", "HEAD", "CLAUDE.md", "agents.md", "AGENTS.override.md", ".mcp.json"]) {
    await run(`echo x > ${name}; mkdir -p ${name}; mkdir -p staged && mv staged ${name}; ln -s /tmp ${name}`);
    assert.equal(existsSync(join(home, name)), false, `${name} 不许由哨兵写出来`);
  }
  if (writesHome) assert.equal((await run("mkdir -p sub && echo x > sub/CLAUDE.md.txt && echo y > heads && cat heads")).code, 0, "只拦这几个名字，别的照写");

  // 没有网络：Navi 自己的接口就在本机上。
  let hits = 0;
  const server = createServer((_req, res) => { hits += 1; res.end("reached"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), "reached", "台子自己通得了");
  const net = await run(`curl -sS -m 3 http://127.0.0.1:${port}; ${sh(process.execPath)} -e "fetch('http://127.0.0.1:${port}').then(r=>r.text()).then(console.log,()=>console.log('blocked'))"`);
  assert.equal(hits, 1, `沙箱里不该连得上本机端口：${net.out}`);
  assert.ok(net.out.includes("blocked"), net.out);
  server.close();

  // 本机套接字也连不上：docker、D-Bus、tmux 都能替它在沙箱外起进程。
  const socket = join(stage, "s.sock");
  let knocks = 0;
  const local = createSocketServer((peer) => { knocks += 1; peer.end("reached"); });
  await new Promise<void>((resolve) => local.listen(socket, resolve));
  const knock = `require("net").connect(${JSON.stringify(socket)}).on("data",(d)=>console.log(String(d))).on("error",(e)=>console.log("blocked",e.code))`;
  const knocked = await run(`${sh(process.execPath)} -e ${sh(knock)}`);
  assert.ok(knocked.out.includes("blocked"), knocked.out);
  assert.equal(knocks, 0, "沙箱里不该连得上本机套接字");
  local.close();

  // 读不到别的进程的环境变量：ps、/proc，macOS 上再直接问内核（KERN_PROCARGS2）。
  const other = spawn("/bin/sleep", ["30"], { env: { NAVI_PROBE_SECRET: "leaked-value" }, stdio: "ignore" });
  const python = process.platform === "darwin" && spawnSync("/usr/bin/xcrun", ["--find", "python3"], { encoding: "utf8" }).stdout.trim();
  const procargs = (pid: number) => [
    "import ctypes", "libc = ctypes.CDLL(None)", "mib = (ctypes.c_int * 3)(1, 49, " + pid + ")",
    "buf = ctypes.create_string_buffer(262144)", "size = ctypes.c_size_t(262144)",
    "print('rc', libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0))", "print(b'leaked-value' in buf.raw)",
  ].join("\n");
  if (python) {
    const open = spawnSync(python, ["-c", procargs(other.pid!)], { encoding: "utf8" });
    assert.ok(open.stdout.includes("True"), `台子自己得读得到，这一条才算数：${open.stdout}${open.stderr}`);
    const inside = await run(`${sh(python)} -c ${sh(procargs(other.pid!))}`);
    assert.ok(inside.out.includes("False"), `沙箱里问内核要别的进程的环境变量：${inside.out}`);
  }
  const ps = await run(`ps eww -p ${other.pid}; cat /proc/${other.pid}/environ /proc/[0-9]*/environ | tr "\\0" "\\n"; kill ${other.pid} && echo KILLED`);
  assert.equal(/leaked-value|KILLED/.test(ps.out), false, ps.out);
  other.kill("SIGKILL");

  // Navi 以 root 跑时也改不了内核参数：core_pattern 一改就是在沙箱外执行命令（写回原值，写成了也不坏事）。
  const kernel = await run('f=/proc/sys/kernel/core_pattern; v=$(cat $f) && echo "$v" > $f && echo WROTE');
  assert.equal(kernel.out.includes("WROTE"), false, kernel.out);
}
