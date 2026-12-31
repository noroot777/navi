// 一条任务此刻怎么说：前面那颗记号是哪一档、跟着的几个字。判据本体在 shared/src/task-look.ts，和电脑上的侧栏同一份；
// 这里只加手机上的口径：归档的不再等任何人、手机没有「指上去看」所以有些话要写出来。
import { hasPendingAcceptCommit, taskDisplayStatus, type TaskListItem } from "@navi/shared";
import { conflictInHand } from "@navi/shared/merge-conflict";
import { deriveTaskStatusIndicator, phraseTone, phraseWord, type PhraseTone, type TaskStatusIndicator } from "@navi/shared/task-look";
import { verifyFailedCount } from "@/lib/taskAttention";

export interface StatusWord {
  text: string;
  tone: PhraseTone;
}

export interface StatusLine {
  /** null = 没有记号：收了尾，或者还没动过。 */
  indicator: TaskStatusIndicator | null;
  /** 第一个是它自己怎么样，后面是另外欠着的事。任务页全写。 */
  words: StatusWord[];
  /** 列表里写的那几个：记号自己说得清的（在跑、待验收、收了尾）不再写一遍。 */
  brief: StatusWord[];
}

/** 合代码撞上的那件事，手机上只报事实（要它去解在网页上点）；没有冲突为 null。 */
function conflictWord(task: TaskListItem): StatusWord | null {
  if (task.mergeConflict) {
    return conflictInHand(task.mergeConflict) ? { text: "正在解决冲突", tone: null } : { text: "有冲突", tone: "ask" };
  }
  return task.prerequisites?.prerequisites.some((link) => link.step === "resolving") ? { text: "前置在解冲突", tone: null } : null;
}

export function statusLine(task: TaskListItem, workers: TaskListItem[] = []): StatusLine {
  if (task.archived) return { indicator: null, words: [{ text: "已归档", tone: null }], brief: [] };
  const indicator = deriveTaskStatusIndicator(task, workers);
  const own: StatusWord = {
    text: phraseWord(task, workers, indicator) ?? taskDisplayStatus(task.status, task.stage, false).label,
    tone: phraseTone(indicator),
  };
  const conflict = conflictWord(task);
  if (conflict && conflict.text === own.text) own.tone = conflict.tone;
  const more: StatusWord[] = [];
  if (conflict && conflict.text !== own.text) more.push(conflict);
  // 合并后不提交那一档，验收完还欠一步提交。
  if (hasPendingAcceptCommit(task)) more.push({ text: "待提交", tone: "ask" });
  // 「等你答复」盖住了验证没过：不补这一句，答完就以为没事了。
  if (indicator === "attention" && task.stage === "verify_failed") more.push({ text: "验证没过", tone: "bad" });
  const failed = verifyFailedCount(workers);
  if (failed) more.push({ text: `${failed} 人验证没过`, tone: "bad" });
  const plain = indicator === null || indicator === "pending" || indicator === "active" || (indicator === "unaccepted" && !own.tone);
  return { indicator, words: [own, ...more], brief: plain ? more : [own, ...more] };
}
