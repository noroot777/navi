// 后台整理开到哪一档（设置项 retroMode，语义见 shared/src/retro.ts 的 RETRO_MODES）。回顾页右上角的整理状态
// 和设置页「工作回顾」那一块是同一份设置的两个入口，档位叫什么只在这里写一次。
import { RETRO_MODES, type RetroMode } from "@navi/shared/retro";

export const RETRO_MODE_LABELS: Record<RetroMode, string> = {
  all: "整理新的并补历史",
  live: "只整理新的",
  paused: "暂停",
};

export const RETRO_MODE_CHOICES = RETRO_MODES.map((value) => ({ value, label: RETRO_MODE_LABELS[value] }));
