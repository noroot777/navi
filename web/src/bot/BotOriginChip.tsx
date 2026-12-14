import type { BotView } from "@navi/shared/bot";
import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import { BotAvatar } from "./BotAvatar.tsx";

// 任务行尾「哪个 Bot 派的」：它的小头像，站在来源图标那一格（Bot 的对话不在任务列表里，那颗来源图标
// 本来也没处可去）。点它去那个 Bot。
export function BotOriginChip({ bot, onOpen }: { bot: BotView; onOpen: (botId: string) => void }) {
  const tip = useHoverTip();
  const label = `${bot.name} 派的`;
  return (
    <span className="task-origin-chip task-origin-chip--bot" {...tip.anchorProps}>
      <button
        type="button"
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          tip.hide();
          onOpen(bot.id);
        }}
      >
        <BotAvatar bot={bot} size="xs" />
      </button>
      <HoverTip at={tip.at}>{label}</HoverTip>
    </span>
  );
}
