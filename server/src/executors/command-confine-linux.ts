// Linux 上的那层沙箱（command-confine.ts 分派过来）：bubblewrap，Claude Code 在 Linux 上用的也是它。
//
// 比 macOS 那份更紧：**家目录也不能写**，临时文件写 `$TMPDIR`（内存里的一块，命令一结束就没了）。家目录顶层有几个名字
// 不许写（LOCKED），而挂载只管得了已经存在的路径，「不许新建叫 .claude 的东西」它表达不出来；拆成只放行里面几个子目录
// 也不行 —— Bot 自己那一轮同时在跑，能赶在挂载前把子目录换成指向项目的软链接，写就漏到项目里去了。
//
// 几处容易想当然的，都是在 Ubuntu 24.04 上试出来的（test-bot-monitor.ts 逐条真跑）：
//  · 装了 bwrap 不等于用得了：Ubuntu 23.10 起默认不许普通用户建用户命名空间。所以能不能用是真起一次试出来的。
//  · 网络命名空间隔不开文件系统里的套接字，只读挂载也挡不住连接：docker、用户的 D-Bus、tmux 都能替它在沙箱外起进程。
//    所以在系统调用上拒（SOCKET_FILTER）。
//  · 进程命名空间一起换掉，别的进程的环境变量（凭证、密钥）就看不见了。`/proc` 还要再锁成只读：Navi 以 root 跑时，
//    `/proc/sys` 里的内核参数照样写得进去（`core_pattern` 一改就是在沙箱外以 root 执行命令）。
//  · 不能带 `--die-with-parent`：哨兵要活过 Navi 重启。
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfinedLaunch } from "./command-confine.js";
import { realIn, spelledScope, type WriteConfinement } from "./write-confine.js";

/** 过滤规则从哪个描述符递进去：0–2 是标准流，3 是放行闸（monitor-spawn.ts）。 */
const FILTER_FD = 4;
/** 沙箱里唯一写得了的地方：`--dev` 自带的内存盘。 */
const SCRATCH = "/dev/shm";

// 系统调用号按架构不同。没列的架构一律用不了。
const SYSCALLS: Partial<Record<string, { audit: number; socket: number; keys: number[] }>> = {
  x64: { audit: 0xc000003e, socket: 41, keys: [248, 249, 250] },
  arm64: { audit: 0xc00000b7, socket: 198, keys: [217, 218, 219] },
};
const IO_URING_SETUP = 425;
const X32_BIT = 0x40000000;
const [AF_INET, AF_INET6, AF_NETLINK] = [2, 10, 16];

/**
 * 经典 BPF 程序（`struct sock_filter[]`）：只建得了 IP 和 netlink 的套接字 —— 它们落在沙箱自己那张空网络里；
 * io_uring 能绕过这里建套接字，内核密钥环里有别的会话的凭证，一起拒。`socketpair` 不拦，node 起子进程要用。
 */
export function socketFilter(arch: string = process.arch): Buffer | null {
  const calls = SYSCALLS[arch];
  if (!calls) return null;
  const [load, jumpEqual, jumpAtLeast, give] = [0x20, 0x15, 0x35, 0x06];
  const [allow, refuse, absent] = [0x7fff0000, 0x00050000 | 1, 0x00050000 | 38];
  type Step = [code: number, value: number, yes?: string, no?: string];
  const steps: Step[] = [
    [load, 4], [jumpEqual, calls.audit, undefined, "refuse"],
    [load, 0], [jumpAtLeast, X32_BIT, "refuse"],
    [jumpEqual, IO_URING_SETUP, "absent"],
    ...calls.keys.map((nr): Step => [jumpEqual, nr, "refuse"]),
    [jumpEqual, calls.socket, undefined, "allow"],
    [load, 16],
    ...[AF_INET, AF_INET6, AF_NETLINK].map((family): Step => [jumpEqual, family, "allow"]),
    [give, refuse], [give, absent], [give, allow],
  ];
  const at: Record<string, number> = { refuse: steps.length - 3, absent: steps.length - 2, allow: steps.length - 1 };
  const program = Buffer.alloc(steps.length * 8);
  steps.forEach(([code, value, yes, no], index) => {
    const skip = (to?: string) => to ? at[to]! - index - 1 : 0;
    program.writeUInt16LE(code, index * 8);
    program.writeUInt8(skip(yes), index * 8 + 2);
    program.writeUInt8(skip(no), index * 8 + 3);
    program.writeUInt32LE(value, index * 8 + 4);
  });
  return program;
}

const BASE = [
  "--unshare-user", "--unshare-all", "--cap-drop", "ALL", "--seccomp", String(FILTER_FD),
  "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--remount-ro", "/proc",
];

const isInside = (root: string, path: string) => path === root || path.startsWith(root === "/" ? "/" : `${root}/`);

/** 在整盘只读的底上，从外往里一层层盖：拒读的盖成空的，里面看得见的再原样挂回来（只读），用软链接登记的把那个链接也补上。 */
export function bubblewrapMounts(confine: WriteConfinement): string[] {
  const scope = spelledScope(confine);
  const real = realIn(confine);
  const spelled = [scope.root, ...scope.dirs, ...scope.files];
  const opens = new Set(spelled.map(real));
  const layers: { path: string; open: boolean; to?: string }[] = [
    ...[...opens].map((path) => ({ path, open: true })),
    ...spelled.filter((path) => !opens.has(path)).map((path) => ({ path, open: true, to: real(path) })),
    ...[...new Set(scope.denied.map(real))].filter((path) => !opens.has(path)).map((path) => ({ path, open: false })),
  ].sort((a, b) => a.path.length - b.path.length);
  const placed: typeof layers = [{ path: "/", open: true }];
  const mounts: string[] = [];
  const blanks: string[] = [];
  for (const layer of layers) {
    // 跟外面那一层一个样的不用再盖；拒读的里面更不能盖 —— 挂载点会把看不见的项目叫什么露出来。
    const outer = placed.findLast((one) => isInside(one.path, layer.path))!;
    const kind = outer.open === layer.open ? null : confine.disk?.kind[layer.path];
    if (!kind) continue;
    placed.push(layer);
    if (layer.to) mounts.push("--symlink", layer.to, layer.path);
    else if (layer.open) mounts.push("--ro-bind", layer.path, layer.path);
    else if (kind === "file") mounts.push("--ro-bind", "/dev/null", layer.path);
    else { mounts.push("--tmpfs", layer.path); blanks.push(layer.path); }
  }
  // 里面的都挂好了再锁上，不然挂载点建不出来。
  return [...mounts, ...blanks.flatMap((path) => ["--remount-ro", path])];
}

/** 先删再用：打开着就读得到，盘上不留文件。用完由调用方关。 */
function openFilter(): number {
  const program = socketFilter();
  if (!program) throw new Error(`没有 ${process.arch} 的系统调用规则`);
  const dir = mkdtempSync(join(tmpdir(), "navi-confine-"));
  try {
    writeFileSync(join(dir, "filter"), program);
    return openSync(join(dir, "filter"), "r");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let works = false;
/** 真起一次空命令。成了就记住；没成下次再试 —— 装上 bubblewrap 或放开限制之后不用重启 Navi。 */
export function bubblewrapWorks(): boolean {
  if (works || !socketFilter()) return works;
  const filter = openFilter();
  try {
    works = spawnSync("bwrap", [...BASE, "/bin/sh", "-c", ":"], { stdio: ["ignore", "ignore", "ignore", "ignore", filter], timeout: 5_000 }).status === 0;
  } finally {
    closeSync(filter);
  }
  return works;
}

export function bubblewrapLaunch(command: string, confine: WriteConfinement): ConfinedLaunch {
  return {
    file: "bwrap",
    args: [...BASE, ...bubblewrapMounts(confine), "/bin/sh", "-c", command],
    env: { TMPDIR: SCRATCH, TMP: SCRATCH, TEMP: SCRATCH },
    fds: [openFilter()],
  };
}
