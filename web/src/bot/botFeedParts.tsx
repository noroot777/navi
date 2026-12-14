import type { ReactNode } from "react";
import { ArrowBendDownRight, Clock } from "@phosphor-icons/react";
import { BOT_SCHEDULE_TASK_LABEL } from "@navi/shared/bot-schedule";
import type { BotMemoryTurnSummary } from "@navi/shared/bot-memory";
import type { TimelineNotice } from "@navi/shared/timeline-notice";
import type { ConversationItem } from "../task-detail/conversationModel.ts";
import { conversationInputAnchor } from "../task-detail/conversationInputs.ts";
import { formatInstant } from "../task-detail/utils.ts";

// Bot 对话里跟普通任务会话长得不一样的几行（docs/bots.md §2–§5）：不是用户这句话引起的回合开头写明缘由
// （任务回报、定时）；压缩 / 清空处一条细线；记住了几条记忆那一行淡字。

type UserItem = Extract<ConversationItem, { kind: "user" }>;

/** 派出的任务回来叫醒 Bot 的那条（server/src/bot/wake.ts 的正文）：开头这一句认得出它。 */
const WAKE_HEAD = "【派出的任务有了结果】";
const WAKE_LINE = /^· (完成了但验证没过|完成|失败|提问|审查结论)：.*?任务 ([A-Za-z0-9_-]{1,64})）/;

export function wakeReports(text: string): { kind: string; taskId: string }[] | null {
  if (!text.startsWith(WAKE_HEAD)) return null;
  return text.split("\n").flatMap((line) => {
    const match = WAKE_LINE.exec(line.trim());
    return match ? [{ kind: match[1]!, taskId: match[2]! }] : [];
  });
}

/** 定时送来的那句里真正要做的事（正文最后一段，标签后面）。 */
function scheduleTask(text: string): string {
  const at = text.lastIndexOf(BOT_SCHEDULE_TASK_LABEL);
  return (at >= 0 ? text.slice(at + BOT_SCHEDULE_TASK_LABEL.length) : text).trim();
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });

/** 系统送来的那两种：Bot 的回答紧跟在下面，这一行就是那一回合的缘由。认不出的返回 null，照普通会话画。 */
export function botInputRow(item: UserItem, card: (taskId: string) => ReactNode): ReactNode {
  if (item.botSchedule) {
    return (
      <div className="bot-cause" {...conversationInputAnchor(item.id)}>
        <Clock size={13} weight="bold" aria-label="定时" />
        <time>{clock(item.botSchedule.at)}</time>
        <span className="bot-cause-text">{scheduleTask(item.text)}</span>
      </div>
    );
  }
  const reports = wakeReports(item.text);
  if (!reports) return null;
  return (
    <div className="bot-cause bot-cause--wake" {...conversationInputAnchor(item.id)}>
      <div className="bot-cause-line">
        <ArrowBendDownRight size={13} weight="bold" aria-hidden="true" />
        <span className="bot-cause-text">派出的任务有了结果</span>
        {item.at && <time>{formatInstant(item.at)}</time>}
      </div>
      {reports.map((report) => (
        <div key={`${report.kind}:${report.taskId}`} className="bot-cause-report">
          <span className="bot-cause-kind">{report.kind}</span>
          {card(report.taskId)}
        </div>
      ))}
    </div>
  );
}

/** 压缩 / 清空的那条细线：对话照旧能往上翻，只是模型从这里起看到的不一样了。 */
export function BotCutLine({ notice }: { notice: Extract<TimelineNotice, { kind: "context.cut" }> }) {
  const label = notice.cut === "clear" ? "上下文已清空" : notice.trigger === "auto" ? "较早的对话已自动压缩" : "较早的对话已压缩";
  return (
    <div className="bot-cut-line" role="separator" aria-label={label}>
      <span>{label}{notice.focus ? ` · ${notice.focus}` : ""}</span>
    </div>
  );
}

/** 「记住了 N 条」：这一回合动了记忆（已撤销的不算），点开记忆面板。 */
export function BotMemoryLine({ summary, onOpen }: { summary: BotMemoryTurnSummary; onOpen: () => void }) {
  const parts = [summary.added ? `记住了 ${summary.added} 条` : "", summary.changed ? `改了 ${summary.changed} 条记忆` : ""].filter(Boolean);
  if (!parts.length) return null;
  return <button type="button" className="bot-memory-line" onClick={onOpen}>{parts.join("，")}</button>;
}
