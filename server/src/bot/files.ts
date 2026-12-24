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
import { readableUploads, uploadFileName, uploadNameOf, type HandableUploads } from "../uploads.js";
import { readConversation, type ConversationEntry } from "./context-record.js";
import type { BotRow } from "./registry.js";

/**
 * 一轮给出去的路径加起来最多多少字符（最近的优先，平常够几十份）：开口名单要写进 CLI 的启动参数，claude 那份要写两遍，
 * 而 Windows 整条命令行只有 32K。更早的重新发一次就又在名单里了。
 */
export const BOT_FILES_CHARS = 8_000;

/** 发给它的、此刻还在、主人也读得到的那几份：绝对路径，新的在前。 */
async function* sentFiles(bot: BotRow, entries: readonly ConversationEntry[], sent: readonly string[] = []): AsyncGenerator<string> {
  const said = entries.filter((entry) => entry.speaker === "user").flatMap((entry) => parseAttachmentText(entry.text).paths);
  const names = new Set([...said, ...sent].reverse().map(uploadNameOf));
  const readable = await readableUploads(bot.ownerUserId);
  for (const name of names) {
    if (!name || !(await readable(name))) continue;
    const path = join(UPLOADS_DIR, name);
    if ((await lstat(path).catch(() => null))?.isFile()) yield path;
  }
}

/** 这一轮给哪几份开口：绝对路径，新的在前。`sent` = 用户正要送进去的这一句带的附件（还没进对话记录）。 */
export async function botAttachments(bot: BotRow, entries: readonly ConversationEntry[], sent: readonly string[] = []): Promise<string[]> {
  const open: string[] = [];
  let left = BOT_FILES_CHARS;
  for await (const path of sentFiles(bot, entries, sent)) {
    left -= path.length;
    if (left < 0) break;
    open.push(path);
  }
  return open;
}

/**
 * Bot 把附件转给一条任务（派活、代答）：哪几份由它在 `attachments` 里明说，只认上面那一个出处里的，不限于这一轮开了口的。
 * `text` = 它写给那条任务的话。里面写到了发给它的附件、却没放进 `attachments` 的退回去让它补：只写在话里的文件，
 * 任务没有它的归属，别的成员打不开，接力到别的机器也不会带过去。
 */
export async function botHandover(bot: BotRow, text: string, attachments: unknown): Promise<{ paths: string[]; handed: HandableUploads } | { error: string }> {
  if (attachments !== undefined && (!Array.isArray(attachments) || attachments.some((path) => typeof path !== "string"))) {
    return { error: "attachments 必须是路径数组" };
  }
  const sent = new Set<string>();
  for await (const path of sentFiles(bot, await readConversation(bot.taskId))) sent.add(path);
  const paths = new Set<string>();
  for (const given of (attachments ?? []) as string[]) {
    const name = uploadNameOf(given);
    const path = name && join(UPLOADS_DIR, name);
    if (!path || !sent.has(path)) return { error: `附件 ${given} 不是用户在这条对话里发给你的，或者已经不在了：照消息里写的路径原样传` };
    paths.add(path);
  }
  // 长的先认、认过就拿掉：一份的名字恰好是另一份的开头时，不会把长的那处也算成短的。
  let rest = text;
  const missing: string[] = [];
  for (const path of [...sent].sort((a, b) => b.length - a.length)) {
    if (!rest.includes(path)) continue;
    rest = rest.replaceAll(path, "");
    if (!paths.has(path)) missing.push(path);
  }
  if (missing.length) return { error: `正文里写到了附件，要同时放进 attachments，文件才会交给那条任务：${missing.join("、")}` };
  return { paths: [...paths], handed: [...paths].map(uploadFileName) as readonly string[] as HandableUploads };
}
