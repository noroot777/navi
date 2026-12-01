// 后台整理开到哪一档（AppSettings.retroMode）在前端的单点。回顾页右上角的整理状态和设置页「工作回顾」那一块
// 是同一份设置的两个入口，两边都从这里取，不各自记一份「刚点的」：各记各的，在一边点了还没存完就换到另一边，
// 那一边按旧值判「已经是这一档了」把最后一次选择丢掉，或者两边各显示一档。
//
// 值由 settingsSync 推进来（同 sendKey.ts / theme.ts）：服务端确认过的那份叠上排着队还没落地的选择，点了立刻
// 显示、同字段的写按点的先后排队发，没存上随下一次推送退回确认值。这个文件不 import api.ts，免得绕成环。
import type { RetroMode } from "@navi/shared/retro";

let current: RetroMode | null = null;
const listeners = new Set<() => void>();

/** 眼下该显示哪一档；还没读到过设置是 null。 */
export const retroMode = (): RetroMode | null => current;

export function syncRetroMode(next: RetroMode): void {
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

export function onRetroModeChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
