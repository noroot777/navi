// 用户在 Bot 对话里发的图片和文件怎么到 Bot 手上。
//
// 上传的文件都在 `UPLOADS_DIR` 一个扁平目录里，那里还有别的任务的附件，对 Bot 整片拒读（bot/confine.ts）。所以发给它的
// 那几份放一份到它自己的家目录 `attachments/`，交给模型的话里把路径换成那一份：
//  · 不在拒读区里逐个文件开口：开口在起跑时定死，插进正在跑的那一轮的附件（原生引导）赶不上；数据目录建在看得见的
//    项目里时，claude 的 deny 又会把里面的开口一起压死；对话越长名单也越长。
//  · 只换交给模型的那一份。对话记录、界面、接力打包认的都还是上传目录的路径，派出去的任务正文里也换回来（`toUploadPaths`）。
//
// 哪些算「发给它的」：归属登记在这条对话上的（uploads.ts，写盘和绑定时就认过人），加上这一句自己带着、主人又读得到的
// （先前挂在别的任务上的附件）。话里提到的别的上传文件不动，照旧读不到。
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { inArray } from "drizzle-orm";
import { db } from "../db/index.js";
import { uploads } from "../db/schema.js";
import { scanUploadNames } from "../handoff-uploads.js";
import { UPLOADS_DIR } from "../paths.js";
import { readableUploads, uploadNameOf } from "../uploads.js";
import { id } from "../util.js";
import { readConversation } from "./context-record.js";
import { botOfTask, type BotRow } from "./registry.js";

export const botFilesDir = (bot: Pick<BotRow, "homeDir">): string => join(bot.homeDir, "attachments");

/**
 * 要交给模型的一段话：里面提到的、发给这个 Bot 的附件放到它手边，路径换成那一份。不是 Bot 的对话原样返回。
 * `sent` = 这一句自己带的附件。放不过去的（原文件没了、磁盘满）路径不换，记一行日志。
 */
export async function withBotFiles(taskId: string, text: string, sent: readonly string[] = []): Promise<string> {
  const bot = await botOfTask(taskId);
  if (!bot) return text;
  const dir = botFilesDir(bot);
  const mentioned = scanUploadNames(text);
  const names = new Set(mentioned);
  // 头一回放文件：以前发过的一起补上。续上的 CLI 会话里它们还写着上传目录的路径，Bot 按文件名来这里找（context-view.ts）。
  if (!(await statOf(dir))) {
    for (const entry of await readConversation(taskId)) {
      if (entry.speaker === "user") for (const name of scanUploadNames(entry.text)) names.add(name);
    }
    await mkdir(dir, { recursive: true });
  }
  let out = text;
  for (const name of await given(bot, names, sent)) {
    if (await place(dir, name) && mentioned.has(name)) out = out.replaceAll(join(UPLOADS_DIR, name), join(dir, name));
  }
  return out;
}

/** Bot 写给别的任务看的话：它手边那一份的路径换回上传目录的，任务才不会指着 Bot 的家目录（删 Bot 时一起没）。 */
export async function toUploadPaths(bot: BotRow, text: string): Promise<string> {
  const dir = botFilesDir(bot);
  let out = text;
  for (const name of scanUploadNames(text, dir)) {
    if (await statOf(join(UPLOADS_DIR, name))) out = out.replaceAll(join(dir, name), join(UPLOADS_DIR, name));
  }
  return out;
}

async function given(bot: BotRow, names: ReadonlySet<string>, sent: readonly string[]): Promise<string[]> {
  if (!names.size) return [];
  const rows = await db.select({ file: uploads.file, taskId: uploads.taskId }).from(uploads).where(inArray(uploads.file, [...names]));
  const own = new Set(rows.filter((row) => row.taskId === bot.taskId).map((row) => row.file));
  const attached = new Set(sent.map(uploadNameOf));
  const readable = await readableUploads(bot.ownerUserId);
  const out: string[] = [];
  for (const name of names) if (own.has(name) || (attached.has(name) && await readable(name))) out.push(name);
  return out;
}

const statOf = (path: string) => lstat(path).catch(() => null);

/** 放一份过去（已经有了就不动）。返回它在不在那里。 */
async function place(dir: string, name: string): Promise<boolean> {
  try {
    // 家目录归 Bot 写，这里在沙箱外面：`attachments` 要是被换成了软链接，照着写就写到别处去了。
    const at = await statOf(dir);
    if (at && !at.isDirectory()) await rename(dir, `${dir}-${id()}`);
    await mkdir(dir, { recursive: true });
    await copyFile(join(UPLOADS_DIR, name), join(dir, name), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return true;
    console.warn(`[navi] 附件 ${name} 没能放到 Bot 手边:`, error);
    return false;
  }
}
