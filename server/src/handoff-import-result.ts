import type { TaskHandoff } from "@navi/shared";

export interface HandoffImportResult {
  ok: true;
  taskId: string;
  workspace: string | null;
  sessionsMigrated: number;
  autoResume: boolean;
  // true = 本机已有这次接力导入的任务,本次是应答丢失后的幂等收口(零副作用)。
  // 源机据此决定取消哪批待发送消息原件:幂等收口只对应第一次带走的那批。
  idempotent?: boolean;
  discussionReceipt?: string;
  // 代码到底落没落到本机:"bundle" = 分支和 worktree 都恢复好了,"none" = 没有 git
  // 载荷,或本机按非 worktree 任务导入(那条路根本不 fetch 分支)。源机靠这一句证明
  // 「确实全量传完了」,才敢删掉自己那份 worktree 和分支;老版本对端不报这个字段,
  // 源机据此保守地什么都不删。
  git?: "bundle" | "none";
  notes: string[];
}

export function replayImport(taskId: string, existingMarker: TaskHandoff): HandoffImportResult {
  return {
    ok: true,
    taskId,
    discussionReceipt: existingMarker.discussionReceipt,
    workspace: null,
    sessionsMigrated: existingMarker.sessions,
    // 收口应答报的是**这次接力当初导入时的事实**(存在 in 标记里),不是本次重放
    // 有没有再触发续跑(幂等收口零副作用,从不重复起跑)。老标记没存这个字段时
    // 按 false 报——宁可让源机以为没续跑,也不能谎报「已在对端跑起来了」。
    autoResume: existingMarker.autoResume ?? false,
    idempotent: true,
    // 收口应答同样报当初导入的事实:那一次代码真落了地,源机就可以放心收尾。
    git: existingMarker.git === "bundle" ? "bundle" : "none",
    notes: ["本机已有这次接力导入的任务(应答曾丢失,本次为幂等收口),未重复导入"],
  };
}
