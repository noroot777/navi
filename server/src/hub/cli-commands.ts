// `navi hub …` 账号层那几条命令的本体（docs/hub.md 10.3、10.5）。登记在 hub-cli.ts，用到时才加载 ——
// `navi help` 不该去开库。
//
// 口径同 `/auth/recovery-hint` 和 scripts/navi-admin.mjs：直接操作数据目录里的库，能碰到这个文件的人本来
// 就拥有一切，给他一条正门不削弱任何东西。账号、邀请、绑定每次请求都现读，服务跑着也能执行。
import { ensureSchema } from "../db/index.js";
import { resolveNaviDbFile } from "../db/path.js";
import { acquireMaintenanceLocks, MaintenanceLockError, NaviOnlineError, type MaintenanceLock } from "../maintenance-lock.js";
import { RUNS_DIR } from "../paths.js";
import { resourceKeysFor } from "../resource-claim.js";
import { liveNaviHolderForDb } from "../singleton.js";
import type { Workplace } from "@navi/shared";
import { hubMachineId, type HubBindingView } from "@navi/shared/hub";
import { instanceConfig, invalidateInstanceConfig } from "../auth/mode.js";
import { issueInvite, listUsers, pendingInviteUserIds, revokeUserKey, updateUser, type UserRow } from "../auth/store.js";
import { INVITE_DAYS } from "../auth/store.js";
import { listBindings, unbindMachine } from "./bindings.js";
import { HubInitError, initInstance, linkBase } from "./init.js";
import { serverWorkplaceGaps } from "./server-workplace-check.js";


class UsageError extends Error {}

/** `--k v` / `--k=v`，只收 `known` 里的键；其余的当位置参数。 */
function parseArgs(args: string[], known: string[]): { flags: Map<string, string>; rest: string[] } {
  const flags = new Map<string, string>();
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) { rest.push(arg); continue; }
    const eq = arg.indexOf("=");
    const key = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
    if (!known.includes(key)) throw new UsageError(`不认识的参数：--${key}`);
    const value = eq < 0 ? args[++i] : arg.slice(eq + 1);
    if (value === undefined || value.startsWith("--")) throw new UsageError(`--${key} 后面要跟一个值`);
    flags.set(key, value);
  }
  return { flags, rest };
}

/**
 * 改实例模式要独占这份数据：服务里缓存着模式、按启动时的模式装配，跑着的时候改库，它照旧按旧模式收写入
 * （空的多人实例改成 Hub 之后还能建出项目，重启后再也打不开）。所以 init 拿的是离线维护那把锁
 * （maintenance-lock.ts）：服务在线就拒；拿着锁的时候服务起不来、另一个 init 也进不来，判据和写入都在锁里。
 */
function exclusiveDataLock(): MaintenanceLock {
  const dbFile = resolveNaviDbFile();
  try {
    return acquireMaintenanceLocks(resourceKeysFor(dbFile, RUNS_DIR), "navi hub init", {
      onlineProbe: () => {
        const holder = liveNaviHolderForDb(dbFile);
        return holder ? `PID ${holder.pid}（${holder.command ?? "navi"}）` : null;
      },
    });
  } catch (error) {
    if (error instanceof NaviOnlineError) {
      throw new RefusalError(`Navi 服务正在用这份数据（${error.detail}）。改模式要先停服务：sudo systemctl stop navi，改完再 sudo systemctl start navi`);
    }
    if (error instanceof MaintenanceLockError) throw new RefusalError(`另一个维护命令正在改这份数据，等它结束再来：\n${error.message}`);
    throw error;
  }
}

/** 跑一条命令：先补齐表，用法错退出码 2，其余可预期的失败退出码 1。`exclusive` 见 exclusiveDataLock。 */
async function command(body: () => Promise<number>, options: { exclusive?: boolean } = {}): Promise<number> {
  let lock: MaintenanceLock | null = null;
  try {
    if (options.exclusive) lock = exclusiveDataLock();
    await ensureSchema();
    invalidateInstanceConfig();
    return await body();
  } catch (error) {
    if (error instanceof UsageError) { console.error(error.message); return 2; }
    if (error instanceof HubInitError || error instanceof RefusalError) { console.error(error.message); return 1; }
    throw error;
  } finally {
    lock?.release();
  }
}

class RefusalError extends Error {}

async function requireMulti(): Promise<void> {
  const { mode } = await instanceConfig();
  if (mode !== "multi") {
    throw new RefusalError(`这台 Navi 还不是多人模式（当前：${mode === "single" ? "自用" : "还没设置"}），没有账号可管。先执行 navi hub init --admin <名字>`);
  }
}

async function requireHub(): Promise<void> {
  await requireMulti();
  if ((await instanceConfig()).workplace !== "local") throw new RefusalError("这台不是 Hub（大家在这台服务器上干活），没有本机绑定");
}

const printLink = (who: string, url: string): void => {
  console.log(`\n「${who}」在自己电脑的浏览器里打开这条链接领取密钥（${INVITE_DAYS} 天内有效）：\n\n  ${url}\n`);
};

function parseInitArgs(args: string[]): { flags: Map<string, string>; workplace: Workplace } {
  const { flags, rest } = parseArgs(args, ["admin", "public-url", "workplace", "root-dir", "dir-name"]);
  if (rest.length) throw new UsageError(`navi hub init 不收位置参数：${rest.join(" ")}`);
  const workplace = (flags.get("workplace") ?? "local") as Workplace;
  if (workplace !== "local" && workplace !== "server") throw new UsageError("--workplace 只能是 local（Hub，缺省）或 server（在这台服务器上干活）");
  if (!flags.get("admin")) throw new UsageError("用法：navi hub init --admin <名字> --public-url https://<域名> [--workplace local|server]");
  return { flags, workplace };
}

export const init = async (args: string[]): Promise<number> => {
  // 用法错在取锁之前报：服务跑着时敲错一个参数，该看到的是「参数不对」，不是「先停服务」。
  let parsed: ReturnType<typeof parseInitArgs>;
  try {
    parsed = parseInitArgs(args);
  } catch (error) {
    if (error instanceof UsageError) { console.error(error.message); return 2; }
    throw error;
  }
  return command(() => runInit(parsed), { exclusive: true });
};

async function runInit({ flags, workplace }: ReturnType<typeof parseInitArgs>): Promise<number> {
  const result = await initInstance({
    admin: flags.get("admin")!, workplace, publicUrl: flags.get("public-url"),
    rootDir: flags.get("root-dir"), dirName: flags.get("dir-name"),
  });
  const what = workplace === "local" ? "Hub（多人模式，大家在各自电脑上干活，这台只当入口）" : "多人模式，大家在这台服务器上干活";
  console.log(`${result.kind === "resume" ? "已补完设置" : result.kind === "from-multi" ? "已改成" : "已设成"}：${what}`);
  console.log(`管理员：${result.admin.name}${result.admin.created ? "（新建）" : "（沿用已有的账号）"}`);
  if (result.inviteUrl) printLink(result.admin.name, result.inviteUrl);
  else console.log("他手上已经有密钥，照旧用它登录。");
  if (workplace === "server") {
    const gaps = serverWorkplaceGaps();
    if (gaps.length) {
      console.log("在这台服务器上干活还缺这些（不影响装好和登录，影响干活）：");
      for (const gap of gaps) console.log(`  · ${gap.name}：${gap.impact}。补法：${gap.fix}`);
      console.log("");
    } else {
      console.log("agent CLI、git、终端组件都在。");
    }
  }
  console.log("启动服务：sudo systemctl start navi");
  return 0;
}

async function userByName(name: string): Promise<UserRow> {
  const rows = await listUsers();
  const user = rows.find((row) => row.name === name);
  if (!user) throw new RefusalError(`没有叫「${name}」的账号。现有：${rows.map((row) => row.name).join("、") || "（一个都没有）"}`);
  return user;
}

/** 抹掉旧密钥和全部会话，发一条新链接（同管理员在网页上点「重置 key」，auth/routes.ts）。 */
async function reissue(user: UserRow): Promise<string> {
  await revokeUserKey(user.id);
  const { hubPublicUrl } = await instanceConfig();
  return `${linkBase(hubPublicUrl)}/claim/${await issueInvite(user.id, null)}`;
}

export const invite = (args: string[]) => command(async () => {
  const name = args.join(" ").trim();
  if (!name) throw new UsageError("用法：navi hub invite <名字>");
  await requireMulti();
  const user = await userByName(name);
  // 停用的人先在网页上恢复：恢复是另一个管理动作，不在发链接时顺手做（store.ts `revokeUserKey`）。
  if (user.status === "suspended") throw new RefusalError(`「${name}」已被停用。先由管理员在网页上恢复他，再发链接`);
  printLink(user.name, await reissue(user));
  console.log(user.keyHash ? "他原来那把密钥和所有登录会话已经作废。" : "他之前没领过的那条链接已经作废。");
  return 0;
});

export const resetAdmin = (args: string[]) => command(async () => {
  await requireMulti();
  const name = args.join(" ").trim();
  const admins = (await listUsers()).filter((row) => row.role === "admin").sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  let admin: UserRow | undefined;
  if (name) {
    admin = admins.find((row) => row.name === name);
    if (!admin) throw new RefusalError(`「${name}」不是管理员。管理员：${admins.map((row) => row.name).join("、") || "（一个都没有）"}`);
  } else {
    admin = admins.find((row) => row.status !== "suspended") ?? admins[0];
    if (!admin) throw new RefusalError("库里一个管理员都没有。用 navi hub invite <名字> 指定一个已有账号，或重跑 navi hub init");
  }
  // 逃生门自己不能被停用挡住（同 navi-admin.mjs invite-admin）：所有管理员都被停用时把这一个放出来，并且说出来。
  if (admin.status === "suspended") {
    await updateUser(admin.id, { status: "invited" });
    console.log(`「${admin.name}」原来是停用状态，已顺带恢复。`);
  }
  printLink(admin.name, await reissue(admin));
  console.log("他原来那把密钥和所有登录会话已经作废。");
  return 0;
});

const STATUS = { invited: "待领取", active: "正常", suspended: "已停用" } as Record<string, string>;

export const users = (args: string[]) => command(async () => {
  if (args.length) throw new UsageError("navi hub users 不收参数");
  await requireMulti();
  const { workplace } = await instanceConfig();
  const pending = await pendingInviteUserIds();
  const bound = workplace === "local" ? await listBindings() : [];
  const rows = (await listUsers()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const row of rows) {
    const parts = [
      row.role === "admin" ? "管理员" : "成员",
      STATUS[row.status] ?? row.status,
      row.keyHash ? "已领密钥" : pending.has(row.id) ? "链接待领" : "没有密钥",
      `上次活动 ${row.lastActiveAt ?? "从没有"}`,
    ];
    if (workplace === "local") {
      const machines = bound.filter((b) => b.userId === row.id);
      parts.push(machines.length ? `本机 ${machines.map(machineLabel).join("、")}` : "没绑本机");
    }
    console.log(`${row.name}\t${parts.join("\t")}`);
  }
  if (!rows.length) console.log("（一个账号都没有）");
  return 0;
});

/** 一台本机在命令行里怎么写：编号（`unbind` 认它，也是网址里 `machine=` 那个）+ 机器名。 */
const machineLabel = (row: HubBindingView): string => `${hubMachineId(row.fingerprint)}（${row.machineName || "没报机器名"}）`;

export const bindings = (args: string[]) => command(async () => {
  if (args.length) throw new UsageError("navi hub bindings 不收参数");
  await requireHub();
  const rows = await listBindings();
  for (const row of rows) {
    console.log([row.userName, hubMachineId(row.fingerprint), row.machineName || "（没报机器名）", `绑定于 ${row.boundAt}`,
      `上次在线 ${row.lastSeenAt ?? "从没连上过"}`, row.fingerprint].join("\t"));
  }
  if (!rows.length) console.log("（还没有本机绑定）");
  return 0;
});

const fingerprintKey = (value: string): string => value.toLowerCase().replace(/[^0-9a-f]/g, "");

export const unbind = (args: string[]) => command(async () => {
  const target = args.join(" ").trim();
  if (!target) throw new UsageError("用法：navi hub unbind <账号名|机器编号|指纹>（账号名下不止一台时要写机器编号；指纹可以只写前 8 位以上，短指纹的连字符照抄也行）");
  await requireHub();
  const rows = await listBindings();
  const byName = rows.filter((row) => row.userName === target);
  const key = fingerprintKey(target);
  const byPrint = key.length >= 8 ? rows.filter((row) => row.fingerprint.startsWith(key)) : [];
  const matched = byName.length ? byName : byPrint;
  if (!matched.length) throw new RefusalError(`没有对得上「${target}」的绑定。用 navi hub bindings 看现有的`);
  if (byName.length > 1) {
    const list = byName.map((row) => `  navi hub unbind ${hubMachineId(row.fingerprint)}\t${row.machineName || "（没报机器名）"}\t上次在线 ${row.lastSeenAt ?? "从没连上过"}`);
    throw new RefusalError(`「${target}」名下有 ${byName.length} 台本机，说清楚解哪一台：\n${list.join("\n")}`);
  }
  if (matched.length > 1) throw new RefusalError(`「${target}」对得上 ${matched.length} 条绑定，多写几位指纹`);
  const row = matched[0]!;
  if (!(await unbindMachine(row.fingerprint, row.userId))) {
    throw new RefusalError(`${row.userName} ↔ ${machineLabel(row)} 这条刚刚变了（已解绑或换绑到别的账号），没动它。用 navi hub bindings 再看一眼`);
  }
  console.log(`已解绑：${row.userName} ↔ ${machineLabel(row)}。这台本机之后再连会被拒。`);
  return 0;
});
