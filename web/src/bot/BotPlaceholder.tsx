import type { BotView } from "@navi/shared/bot";
import { BotAvatar } from "./BotAvatar.tsx";

// 选中 Bot 时侧栏和主区的占位：对话、派过的任务、设置由 Bot 页面那条任务接上（docs/bots.md §7）。
// 路由和选中状态已经在 WorkspaceShell 里（`?bot=<id>`），这里只把「在看谁」画出来。

export function BotSidebarPanel({ bot }: { bot: BotView | null }) {
  return (
    <div className="bot-panel">
      <div className="bot-panel-head">
        {bot && <BotAvatar bot={bot} size="head" />}
        <b>{bot?.name ?? ""}</b>
      </div>
    </div>
  );
}

export function BotHome({ bot }: { bot: BotView | null }) {
  return (
    <section className="bot-home" aria-label={bot?.name ?? "Bot"}>
      {bot && <BotAvatar bot={bot} size="hero" />}
      <b>{bot?.name ?? ""}</b>
    </section>
  );
}
