import { createContext, useContext } from "react";
import type { BotSource } from "@navi/shared/bot";
import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import { BotAvatar } from "./BotAvatar.tsx";

// 任务页右上角「哪个 Bot 派的」（docs/bots.md §8）：头像 + 名字，点它回到那个 Bot 的对话。Bot 删了，
// 名字和头像是删时留下的，灰着、点不进去。「进 Bot」由工作区提供（任务页、团队页、duet 页都在它底下）。

export const OpenBotContext = createContext<((botId: string) => void) | null>(null);

export function BotSourceChip({ source }: { source: BotSource }) {
  const open = useContext(OpenBotContext);
  const tip = useHoverTip();
  const said = source.deleted ? `${source.label} 派的 · 这个 Bot 已删除` : `${source.label} 派的 · 回到对话`;
  const body = <><BotAvatar bot={source} size="xs" /><span>{source.name}</span></>;
  return (
    <span className={`bot-source-chip${source.deleted ? " is-deleted" : ""}`} {...tip.anchorProps}>
      {source.deleted || !open
        ? <span role="img" aria-label={said}>{body}</span>
        : <button type="button" aria-label={said} onClick={() => { tip.hide(); open(source.botId); }}>{body}</button>}
      <HoverTip at={tip.at}>{said}</HoverTip>
    </span>
  );
}
