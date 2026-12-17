import type { BotView } from "@navi/shared/bot";
import { botAvatarUrl } from "./botAvatar.ts";

// Bot 一律是圆的（项目是圆角方块），一眼分得开「谁」和「哪儿」。busy = 在干活：右下角一颗呼吸的绿点；
// unread = 说完了还没看（bot/botUnread.ts）：右上角一颗实心点。
export function BotAvatar({ bot, size = "xs", busy = false, unread = false }: {
  bot: Pick<BotView, "avatar">;
  size?: "xs" | "msg" | "head" | "rail" | "hero";
  busy?: boolean;
  unread?: boolean;
}) {
  return (
    <span className={`bot-avatar bot-avatar--${size}${busy ? " is-busy" : ""}${unread ? " is-unread" : ""}`} aria-hidden="true">
      <img src={botAvatarUrl(bot.avatar)} alt="" draggable={false} />
    </span>
  );
}
