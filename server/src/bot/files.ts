// 用户在 Bot 对话里发的图片和文件：Bot 按消息里写的那个路径直接读原件，这一轮的沙箱给它们逐份开口（bot/confine.ts）。
//
// 上传的文件都在 `UPLOADS_DIR` 一个扁平目录里，别的任务的附件也在，所以那里整片拒读、只开发给它的这几份。一份文件从头到尾
// 只有一个路径：对话记录、界面、派出去的任务、代答、接力说的都是同一个。不拷到它家目录去 —— 一份文件两个路径，就得处处
// 换过去又换回来，正文里的路径断不准到哪为止，换错一处就是拿错文件。
//
// 哪些算「发给它的」只有一个出处：对话记录里用户那几句自己带的附件，加上正要送进去的这一句。系统代写的话、Bot 自己说的、
// 用户在正文里顺口写到的路径都不算；主人自己读不到的（多人模式）也不开。
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { parseAttachmentText } from "@navi/shared/attachments";
import { UPLOADS_DIR } from "../paths.js";
import { readableUploads, uploadNameOf } from "../uploads.js";
import type { ConversationEntry } from "./context-record.js";
import type { BotRow } from "./registry.js";

/**
 * 一轮给出去的路径加起来最多多少字符（最近的优先，平常够几十份）：开口名单要写进 CLI 的启动参数，claude 那份要写两遍，
 * 而 Windows 整条命令行只有 32K。更早的重新发一次就又在名单里了。
 */
export const BOT_FILES_CHARS = 8_000;

/** 这一轮给哪几份开口：绝对路径，新的在前。`sent` = 用户正要送进去的这一句带的附件（还没进对话记录）。 */
export async function botAttachments(bot: BotRow, entries: readonly ConversationEntry[], sent: readonly string[] = []): Promise<string[]> {
  const said = entries.filter((entry) => entry.speaker === "user").flatMap((entry) => parseAttachmentText(entry.text).paths);
  const names = new Set([...said, ...sent].reverse().map(uploadNameOf));
  const readable = await readableUploads(bot.ownerUserId);
  const open: string[] = [];
  let left = BOT_FILES_CHARS;
  for (const name of names) {
    if (!name || !(await readable(name))) continue;
    const path = join(UPLOADS_DIR, name);
    if (!(await lstat(path).catch(() => null))?.isFile()) continue;
    left -= path.length;
    if (left < 0) break;
    open.push(path);
  }
  return open;
}
