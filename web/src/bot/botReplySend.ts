// Bot 对话那颗发送键（同任务页的 task-detail/replySend.ts，按结果说一句话）。差在两处：没有「换执行器」确认闸 ——
// Bot 是主人自己的；`@` 的执行器不是来答这一句的人，是这句话派出去的任务交给谁（服务端 bot/turn.ts `splitBotMention`）。
import type { ComponentProps } from "react";
import type { Task } from "@navi/shared";
import { api } from "../lib/api.ts";
import { createClientId } from "../lib/clientId.ts";
import { localeDateTime } from "../lib/localeFormat.ts";
import type { Notify } from "../lib/notify.ts";
import type { useConversation } from "../lib/useConversation.ts";
import type { ReplyBox } from "../task-detail/ReplyBox.tsx";

type SendReply = ComponentProps<typeof ReplyBox>["onSend"];

export function botReplySend({ task, conversation, notify }: {
  task: Pick<Task, "id">;
  conversation: Pick<ReturnType<typeof useConversation>, "addUser">;
  notify: Notify;
}): SendReply {
  return async (text, attachments, { executorLabel: _, ...options }) => {
    const clientKey = createClientId();
    const result = await api.replyTask(task.id, text, { attachments, ...options, clientKey });
    if ("scheduled" in result) {
      notify(result.message.mode === "queued" ? "它正在回答，这一句排在后面，答完自动发出"
        : result.message.mode === "after" ? "已安排在所选任务完成后发送"
        : `已安排 ${localeDateTime(result.message.sendAt)} 发送`);
      return result;
    }
    // 压缩 / 清空：本地操作，没有话发给模型，不画成一条用户消息。
    if ("contextCommand" in result) {
      notify(result.text);
      return result;
    }
    if ("command" in result) {
      notify(result.recorded ? "原生命令已执行，结果见对话" : result.text);
      return result;
    }
    conversation.addUser(text, attachments, { clientKey });
    return result;
  };
}
