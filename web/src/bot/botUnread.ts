import type { BotView } from "@navi/shared/bot";
import { coversRead, type TaskReadEntry, type TaskReads } from "@navi/shared/task-reads";

// Bot 说完一轮、人还没看：窄栏头像上挂一颗点。对话就是一条任务，所以「看没看过」直接记在任务的已读记录里
// （按人存在服务端，lib/taskReadSync.ts），换设备、刷新都还在。
//
// 两头各认一件事实，别拿别的东西代替：
//  · 「说完了」= 服务端回合账上最后一次说完的时刻（BotView.lastReplyAt）。不拿对话任务的 updatedAt：改名、换执行器
//    也会推动它，新建的空对话也有。
//  · 「看过了」= 对话页摆在人眼前的那一版正文到了哪一轮（useConversation 的 shownThrough，跟回合账同一个时刻）。
//    两边是同一把尺子：正文没追上最新一轮，记下的就盖不住它。头像上亮不亮只看这份已读记录，不另外按「选中了谁」
//    压掉 —— 选中了、但内容没摆出来（窄屏切回列表、页面在后台、正文没读下来）就该亮着。

/** 头像右上角那颗点的意思，给读屏念（头像本身 aria-hidden）。 */
export const BOT_UNREAD_LABEL = "说完了还没看";

type BotReply = Pick<BotView, "taskId" | "lastReplyAt">;

/** 回合收口的时刻 → 已读记录的一条。 */
function markAt(kind: string, at: string | null): TaskReadEntry | null {
  const ms = at ? Date.parse(at) : NaN;
  return Number.isFinite(ms) ? { event: `${kind}:${at}`, round: ms } : null;
}

/** 这个 Bot 最新一轮要被哪一条已读盖住才算看过；还没说过话没有。 */
export function botReadMark(bot: BotReply): TaskReadEntry | null {
  return markAt("bot-reply", bot.lastReplyAt);
}

/** 正文摆到了 shownThrough 那一轮：看过它该记下的那一条。 */
export function seenThroughMark(shownThrough: string | null): TaskReadEntry | null {
  return markAt("bot-seen", shownThrough);
}

/** 哪几个 Bot 说完了还没被看过。 */
export function unreadBotIds(bots: (BotReply & Pick<BotView, "id">)[], reads: TaskReads): Set<string> {
  const out = new Set<string>();
  for (const bot of bots) {
    const mark = botReadMark(bot);
    if (mark && !coversRead(reads[bot.taskId], mark)) out.add(bot.id);
  }
  return out;
}
