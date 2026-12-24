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
import { parseAttachmentText } from "@navi/shared/attachments";
import { jsonEscaped } from "../handoff-uploads.js";
import { UPLOADS_DIR } from "../paths.js";
import { UPLOAD_NAME_RUN } from "../upload-names.js";
import { readableUploads, taskUploadNames, uploadNameOf } from "../uploads.js";
import { id } from "../util.js";
import { readConversation, type ConversationEntry } from "./context-record.js";
import { botOfTask, type BotRow } from "./registry.js";

export const botFilesDir = (bot: Pick<BotRow, "homeDir">): string => join(bot.homeDir, "attachments");

/** 用户在这几段对话里带过的附件（只认附件块，不认正文里随口写的路径）。 */
export const sentAttachments = (entries: readonly ConversationEntry[]): string[] =>
  entries.filter((entry) => entry.speaker === "user").flatMap((entry) => parseAttachmentText(entry.text).paths);

/** 一个 Bot 的附件账。只记在内存里：重启后从对话记录重建，盘上留不下「补过了」的假记号。 */
interface Shelf {
  /** 对话记录里以前的附件认过一遍了。 */
  scanned: boolean;
  /** 用户带给它的附件名（读不读得到每次另问）。 */
  sent: Set<string>;
  /** 该在它手边、还没放成的：每一轮都再试，放成了或原文件确实没了才划掉。 */
  owed: Set<string>;
}
const shelves = new Map<string, Shelf>();

/**
 * 要交给模型的一段话：里面提到的、发给这个 Bot 的附件放到它手边，路径换成那一份；以前欠着的顺带补上 —— 续上的 CLI 会话
 * 里它们还写着上传目录的路径，Bot 按文件名来这里找（context-view.ts）。不是 Bot 的对话原样返回。
 * `sent` = 用户在这段话里带的附件。放不过去的路径不换，记一行日志。
 */
export async function withBotFiles(taskId: string, text: string, sent: readonly string[] = []): Promise<string> {
  const bot = await botOfTask(taskId);
  if (!bot) return text;
  const shelf = await shelfOf(bot);
  noteSent(shelf, sent);
  const { own, known } = await knownTo(bot, shelf);
  const readable = await readableUploads(bot.ownerUserId);
  const dir = botFilesDir(bot);
  const here = new Set<string>();
  for (const name of new Set([...namesIn(text, UPLOADS_DIR, known), ...shelf.owed])) {
    const outcome = own.has(name) || await readable(name) ? await place(dir, name) : "failed";
    if (outcome === "failed") shelf.owed.add(name);
    else shelf.owed.delete(name);
    if (outcome === "here") here.add(name);
  }
  return swapDir(text, UPLOADS_DIR, dir, known, here);
}

/**
 * Bot 写给别的任务看的话（派活的正文、代答）：它手边那一份的路径换回上传目录的，任务才不会指着 Bot 的家目录（删 Bot 时
 * 一起没）。名字是 Bot 写的：只认发给过它的，再问主人读不读得到，最后才碰盘 —— 换没换不能变成「别人有没有这个文件」的
 * 答案（同 upload-routes.ts 没权限与不存在回同一句话）。
 */
export async function toUploadPaths(bot: BotRow, text: string): Promise<string> {
  const dir = botFilesDir(bot);
  const { known } = await knownTo(bot, await shelfOf(bot));
  const readable = await readableUploads(bot.ownerUserId);
  const back = new Set<string>();
  for (const name of namesIn(text, dir, known)) if (await readable(name) && await isFile(join(UPLOADS_DIR, name))) back.add(name);
  return swapDir(text, dir, UPLOADS_DIR, known, back);
}

function noteSent(shelf: Shelf, paths: readonly string[]): void {
  for (const name of paths.map(uploadNameOf)) if (name) shelf.sent.add(name);
}

/** 头一回用到时把对话记录里以前的附件认一遍，都先记成欠着。记录这次没读成不拦这一轮，下一轮再认。 */
async function shelfOf(bot: BotRow): Promise<Shelf> {
  const shelf = shelves.get(bot.id) ?? { scanned: false, sent: new Set<string>(), owed: new Set<string>() };
  shelves.set(bot.id, shelf);
  if (shelf.scanned) return shelf;
  try {
    const entries = await readConversation(bot.taskId);
    noteSent(shelf, sentAttachments(entries));
    const said = entries.filter((entry) => entry.speaker === "user").map((entry) => entry.text).join("\n");
    for (const name of namesIn(said, UPLOADS_DIR, (await knownTo(bot, shelf)).known)) shelf.owed.add(name);
    shelf.scanned = true;
  } catch (error) {
    console.warn(`[navi] Bot ${bot.id} 以前的附件没认出来，下一轮再试:`, error);
  }
  return shelf;
}

/** 发给过这个 Bot 的全部附件（文件头）。`own` = 归属就登记在这条对话上的。 */
async function knownTo(bot: BotRow, shelf: Shelf): Promise<{ own: Set<string>; known: Set<string> }> {
  const own = new Set(await taskUploadNames(bot.taskId));
  return { own, known: new Set([...own, ...shelf.sent]) };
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
    const source = await lstat(join(UPLOADS_DIR, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!source?.isFile()) {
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

/**
 * 路径后面这一截开头是哪个文件。文件名和正文用的字有重叠（「…截图.png里的按钮」「…report.pdf.」），光看文字断不出名字到哪
 * 为止，所以拿发给过它的名字去对，取最长的。后面还接着字母数字的是另一个名字（`a.txt` 与 `a.txt.bak`），不算。
 */
function nameAt(rest: string, known: ReadonlySet<string>): string | null {
  const run = UPLOAD_NAME_RUN.exec(rest)?.[0] ?? "";
  let found: string | null = null;
  for (const name of known) {
    if (name.length > (found?.length ?? 0) && run.startsWith(name) && !/^[._-]*[A-Za-z0-9]/.test(run.slice(name.length))) found = name;
  }
  return found;
}

function namesIn(text: string, dir: string, known: ReadonlySet<string>): Set<string> {
  const names = new Set<string>();
  for (const prefix of new Set(spellings(dir))) {
    for (const rest of text.split(prefix).slice(1)) {
      const name = nameAt(rest, known);
      if (name) names.add(name);
    }
  }
  return names;
}

/**
 * `names` 里的文件，目录从 `from` 换成 `to`；别的不动。名字后面紧跟着说明的隔开一格：后面读这段话的（接力打包按整截
 * 名字找文件，handoff-uploads.ts；收到路径的智能体）手里没有这份名单，断不出名字到哪为止。
 */
function swapDir(text: string, from: string, to: string, known: ReadonlySet<string>, names: ReadonlySet<string>): string {
  if (!names.size) return text;
  const target = spellings(to);
  let out = text;
  for (const [index, prefix] of spellings(from).entries()) {
    const [head, ...rest] = out.split(prefix);
    out = head + rest.map((part) => {
      const name = nameAt(part, known);
      if (!name || !names.has(name)) return prefix + part;
      const glued = UPLOAD_NAME_RUN.exec(part)![0] !== name;
      return `${target[index]}${name}${glued ? " " : ""}${part.slice(name.length)}`;
    }).join("");
  }
  return out;
}
