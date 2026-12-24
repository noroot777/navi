// 用户在 Bot 对话里发的图片和文件怎么到 Bot 手上。
//
// 上传的文件都在 `UPLOADS_DIR` 一个扁平目录里，那里还有别的任务的附件，对 Bot 整片拒读（bot/confine.ts）。所以发给它的
// 那几份放一份到它自己的家目录 `attachments/`，交给模型的话里把路径换成那一份：
//  · 不在拒读区里逐个文件开口：开口在起跑时定死，插进正在跑的那一轮的附件（原生引导）赶不上；数据目录建在看得见的
//    项目里时，claude 的 deny 又会把里面的开口一起压死；对话越长名单也越长。
//  · 只换交给模型的那一份。对话记录、界面、接力打包认的都还是上传目录的路径，派出去的任务正文里也换回来（`toUploadPaths`）。
//
// 哪些算「发给它的」：归属登记在这条对话上的（uploads.ts，写盘和绑定时就认过人）；用户哪一句自己带着、主人又读得到的
// —— 归属一份文件只记一条任务，先前挂在别处的附件不会改挂过来，所以不能只认归属。话里提到的别的上传文件不动，照旧
// 读不到。家目录里有什么不算凭据：那里归 Bot 写，它摆一个同名的假文件，就能让这里替它把读不到的原件拷过去。
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, rename, rm } from "node:fs/promises";
import { join, sep } from "node:path";
import { inArray } from "drizzle-orm";
import { parseAttachmentText } from "@navi/shared/attachments";
import { db } from "../db/index.js";
import { uploads } from "../db/schema.js";
import { jsonEscaped } from "../handoff-uploads.js";
import { UPLOADS_DIR } from "../paths.js";
import { UPLOAD_NAME_RUN } from "../upload-names.js";
import { readableUploads, uploadNameOf } from "../uploads.js";
import { id } from "../util.js";
import { readConversation, type ConversationEntry } from "./context-record.js";
import { botOfTask, type BotRow } from "./registry.js";

export const botFilesDir = (bot: Pick<BotRow, "homeDir">): string => join(bot.homeDir, "attachments");

/** 用户在这几段对话里带过的附件（只认附件块，不认正文里随口写的路径）。 */
export const sentAttachments = (entries: readonly ConversationEntry[]): string[] =>
  entries.filter((entry) => entry.speaker === "user").flatMap((entry) => parseAttachmentText(entry.text).paths);

/**
 * 要交给模型的一段话：里面提到的、发给这个 Bot 的附件放到它手边，路径换成那一份。不是 Bot 的对话原样返回。
 * `sent` = 用户在这段话里带的附件。放不过去的（原文件没了、磁盘满）路径不换，记一行日志。
 */
export async function withBotFiles(taskId: string, text: string, sent: readonly string[] = []): Promise<string> {
  const bot = await botOfTask(taskId);
  if (!bot) return text;
  await catchUp(bot);
  noteSent(bot, sent);
  const dir = botFilesDir(bot);
  const here = new Set<string>();
  for (const name of await given(bot, namesIn(text, UPLOADS_DIR))) if (await place(dir, name) === "here") here.add(name);
  return swapDir(text, UPLOADS_DIR, dir, here);
}

/**
 * Bot 写给别的任务看的话（派活的正文、代答）：它手边那一份的路径换回上传目录的，任务才不会指着 Bot 的家目录（删 Bot 时
 * 一起没）。先问主人读不读得到、再碰盘：名字是 Bot 写的，换没换不能变成「别人有没有这个文件」的答案（同 upload-routes.ts
 * 没权限与不存在回同一句话）。
 */
export async function toUploadPaths(bot: BotRow, text: string): Promise<string> {
  const dir = botFilesDir(bot);
  const readable = await readableUploads(bot.ownerUserId);
  const back = new Set<string>();
  for (const name of namesIn(text, dir)) if (await readable(name) && await isFile(join(UPLOADS_DIR, name))) back.add(name);
  return swapDir(text, dir, UPLOADS_DIR, back);
}

/** 用户带给每个 Bot 的附件名：来自对话记录（catchUp）和这之后的每一句，后面的话再提到时凭它认。读不读得到每次另问。 */
const sentTo = new Map<string, Set<string>>();

function noteSent(bot: BotRow, paths: readonly string[]): void {
  const names = sentTo.get(bot.id) ?? new Set<string>();
  for (const name of paths.map(uploadNameOf)) if (name) names.add(name);
  sentTo.set(bot.id, names);
}

/** 以前发过的附件已经补齐的 Bot。只记在内存里：重启后再核一遍，盘上留不下「补过了」的假记号。 */
const caughtUp = new Set<string>();

/**
 * 以前发过的附件补到它手边（升级前发的、上次没放成的）：续上的 CLI 会话里它们还写着上传目录的路径，Bot 按文件名来这里
 * 找（context-view.ts）。有一份没放成就不算补齐，下一轮再来；补不成不拦这一轮。
 */
async function catchUp(bot: BotRow): Promise<void> {
  if (caughtUp.has(bot.id)) return;
  try {
    const entries = await readConversation(bot.taskId);
    const said = entries.filter((entry) => entry.speaker === "user").map((entry) => entry.text).join("\n");
    noteSent(bot, sentAttachments(entries));
    let whole = true;
    for (const name of await given(bot, namesIn(said, UPLOADS_DIR))) {
      if (await place(botFilesDir(bot), name) === "failed") whole = false;
    }
    if (whole) caughtUp.add(bot.id);
  } catch (error) {
    console.warn(`[navi] Bot ${bot.id} 以前的附件没补上，下一轮再试:`, error);
  }
}

/** 这几个名字里，哪些是发给这个 Bot 的（文件头）。 */
async function given(bot: BotRow, names: ReadonlySet<string>): Promise<string[]> {
  if (!names.size) return [];
  const rows = await db.select({ file: uploads.file, taskId: uploads.taskId }).from(uploads).where(inArray(uploads.file, [...names]));
  const own = new Set(rows.filter((row) => row.taskId === bot.taskId).map((row) => row.file));
  const sent = sentTo.get(bot.id);
  const readable = await readableUploads(bot.ownerUserId);
  const out: string[] = [];
  for (const name of names) if (own.has(name) || (sent?.has(name) && await readable(name))) out.push(name);
  return out;
}

const statOf = (path: string) => lstat(path).catch(() => null);
const isFile = async (path: string) => !!(await statOf(path))?.isFile();

/** 放一份过去（已经有了就不动）。`gone` = 原文件没了，再试也没用；`failed` = 这一次没放成。 */
async function place(dir: string, name: string): Promise<"here" | "gone" | "failed"> {
  const part = join(dir, `.${id()}.part`);
  try {
    // 家目录归 Bot 写，这里在沙箱外面：`attachments` 要是被换成了软链接，照着写就写到别处去了。
    const at = await statOf(dir);
    if (at && !at.isDirectory()) await rename(dir, `${dir}-${id()}`);
    if (await isFile(join(dir, name))) return "here";
    if (!(await isFile(join(UPLOADS_DIR, name)))) {
      console.warn(`[navi] 附件 ${name} 的原文件没了，给不了 Bot`);
      return "gone";
    }
    await mkdir(dir, { recursive: true });
    // 拷完整了才挂上正式的名字：拷到一半断了，留下的半截不会被当成有了。
    await copyFile(join(UPLOADS_DIR, name), part, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await rename(part, join(dir, name));
    return "here";
  } catch (error) {
    console.warn(`[navi] 附件 ${name} 没能放到 Bot 手边:`, error);
    await rm(part, { force: true }).catch(() => undefined);
    return "failed";
  }
}

/** 一个目录在文本里的几种写法：原样、JSON 转义过的、（Windows）正斜杠的。POSIX 下是同一种。 */
const spellings = (dir: string): string[] => {
  const raw = dir + sep;
  return [raw, jsonEscaped(raw), raw.replaceAll("\\", "/")];
};

function namesIn(text: string, dir: string): Set<string> {
  const names = new Set<string>();
  for (const prefix of new Set(spellings(dir))) {
    for (const rest of text.split(prefix).slice(1)) {
      const name = UPLOAD_NAME_RUN.exec(rest)?.[0];
      if (name) names.add(name);
    }
  }
  return names;
}

/** 名单上的文件，目录从 `from` 换成 `to`。按整个文件名认：名字只是开头一样的不动。 */
function swapDir(text: string, from: string, to: string, names: ReadonlySet<string>): string {
  if (!names.size) return text;
  const target = spellings(to);
  let out = text;
  for (const [index, prefix] of spellings(from).entries()) {
    const [head, ...rest] = out.split(prefix);
    out = head + rest.map((part) => (names.has(UPLOAD_NAME_RUN.exec(part)?.[0] ?? "") ? target[index] : prefix) + part).join("");
  }
  return out;
}
