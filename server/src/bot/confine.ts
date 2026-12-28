// Bot 这一回合的读写范围（executors/write-confine.ts 的输入）。白名单的三层见那个文件头，这里只负责把名单列全：
//
//  拒读（hiddenPaths）：
//   · 整片的用户数据区：这台机器的用户目录（macOS `/Users`、`/Volumes`，Linux `/home` 一类）、跑 Navi 的那个人的家、
//     多人模式的用户根目录 —— 别人的项目、CLI 自己存的会话（`~/.claude`、`~/.codex`）、各种凭据都在这里面；
//   · Navi 自己的数据：数据目录（里面有运行记录、上传、数据库、各用户的 CLI 目录）、所有 Bot 的家目录，以及单独
//     改过位置的运行记录 / 上传 / 数据库；
//   · 点名的：看不见的项目、宿主 CLI 的配置与会话目录（含环境变量改过位置的）。这些多半已经落在上面的整片区域里，
//     再点一次名，是为了它们落在开口里（项目建在 ~ 上、数据目录在可见的 navi 仓库里）时照样拒。
//  开口：看得见的项目（只读）、家目录（可写）、git 的全局配置和用户发给它的附件（逐份、只读，bot/files.ts）。
//
// 可见集跟回合凭证同一份（bot/scope.ts）。每一轮起跑现算，收回从下一轮起生效（executors/write-confine.ts 头部）。
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentType } from "@navi/shared";
import { db } from "../db/index.js";
import { projects } from "../db/schema.js";
import { resolveNaviDbFile } from "../db/path.js";
import type { DiskSurvey } from "../executors/disk-survey.js";
import { norm, spelledScope, withDiskSurvey, type WriteConfinement } from "../executors/write-confine.js";
import { isMultiUser, rootDirOf } from "../auth/mode.js";
import { BOTS_DIR, DATA_DIR, RUNS_DIR, UPLOADS_DIR } from "../paths.js";
import type { BotRow } from "./registry.js";
import { botVisibleProjectIds } from "./scope.js";

/** 这台机器上整片的用户数据区。系统目录（/usr、/System、/tmp …）不算：工具链要读它们。 */
const USER_DATA_ROOTS: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: ["/Users", "/Volumes"],
  linux: ["/home", "/root", "/mnt", "/media", "/srv"],
};

function hostCliDirs(): string[] {
  const home = homedir();
  return [
    join(home, ".claude"), join(home, ".claude.json"), join(home, ".codex"),
    ...[process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME].filter((dir): dir is string => !!dir),
  ];
}

/** 不管是谁都拒读的那几片：用户数据区、Navi 自己的数据、宿主 CLI 的配置与会话。 */
async function baseHiddenPaths(): Promise<string[]> {
  const dbFile = resolveNaviDbFile();
  return [
    ...(USER_DATA_ROOTS[process.platform] ?? []), homedir(), ...(await isMultiUser() ? [await rootDirOf()] : []),
    DATA_DIR, BOTS_DIR, RUNS_DIR, UPLOADS_DIR, dbFile, `${dbFile}-wal`, `${dbFile}-shm`,
    ...hostCliDirs(),
  ];
}

/** `given` = 调用方已经算好的可见集（这一轮送进来的回报按它展开的），不给就现算。`attachments` = 用户发给它的附件。`command` 见 withDiskSurvey。 */
export async function botConfinement(bot: BotRow, given?: ReadonlySet<string>, attachments: readonly string[] = [], command?: readonly string[]): Promise<WriteConfinement> {
  const [rows, visible, base] = await Promise.all([
    db.select({ id: projects.id, repoPath: projects.repoPath, botId: projects.botId }).from(projects),
    given ?? botVisibleProjectIds(bot),
    baseHiddenPaths(),
  ]);
  const ordinary = rows.filter((row) => !row.botId);
  const home = homedir();
  return withDiskSurvey({
    writeRoot: bot.homeDir,
    protectedPaths: ordinary.filter((row) => visible.has(row.id)).map((row) => row.repoPath),
    hiddenPaths: [
      ...base,
      ...rows.filter((row) => row.botId && row.botId !== bot.id).map((row) => row.repoPath),
      ...ordinary.filter((row) => !visible.has(row.id)).map((row) => row.repoPath),
    ],
    readFiles: [join(home, ".gitconfig"), join(home, ".config", "git"), ...attachments],
  }, process.platform, command);
}

/** 一个原因最多点名这么多处：名单长的时候能有上千处，全写出来比用户的话还长。 */
const UNREADABLE_NAMED = 30;

/** 看得见却读不到的，按原因归到一起，一个原因一行。 */
export function unreadableLines(shut: Readonly<DiskSurvey["shut"]>): string {
  const reasons = [...new Set(shut.map(({ why }) => why))];
  return reasons.map((why) => {
    const paths = shut.filter((one) => one.why === why).map(({ path }) => path);
    const rest = paths.length > UNREADABLE_NAMED ? ` 等 ${paths.length} 处（没列全，别的地方读不到时多半也在里面）` : "";
    return `- ${paths.slice(0, UNREADABLE_NAMED).join("、")}${rest}：${why}`;
  }).join("\n");
}

/**
 * 登记的是软链接的可见项目，命令里只有写真实位置才读得到的，一个一行。那个链接自己在拒读区里：codex 会把放行的路径换成
 * 真实位置，claude 在 Linux 上把整片换成空的，链接都留不下来。读文件的工具、agy、macOS 上的 claude 两种写法都行；codex 在 Linux
 * 上两种写法各挂了一份，也不用换。
 */
export function relocatedLines(confine: WriteConfinement, agent: AgentType, platform: NodeJS.Platform = process.platform): string {
  const { disk } = confine;
  if (!disk || agent !== (platform === "linux" ? "claude" : "codex")) return "";
  const { dirs, links } = spelledScope(confine, platform);
  return [...new Set(confine.protectedPaths.map(norm))].filter((path) => dirs.includes(path) && disk.links[path]?.some((link) => links.includes(link)))
    .map((path) => `- ${path} → ${disk.real[path]}`).join("\n");
}

/**
 * 一个什么都看不见的范围：只能写 `writeRoot`（一次性调用自己的临时目录），没有开口，项目、用户数据、Navi 的数据
 * 一概读不到。给不该碰任何东西的一次性模型调用用（toolless-cli.ts）。
 */
export async function sealedConfinement(writeRoot: string): Promise<WriteConfinement> {
  const [rows, base] = await Promise.all([db.select({ repoPath: projects.repoPath }).from(projects), baseHiddenPaths()]);
  return withDiskSurvey({ writeRoot, protectedPaths: [], hiddenPaths: [...base, ...rows.map((row) => row.repoPath)] });
}
