// 整理档位（设置项 retroMode）在前端的单点。回顾页右上角的整理状态和设置页「工作回顾」那一块是同一份设置的两个
// 入口，两边都从这里取、经这里改。
//
// 不走整份设置的快照（lib/settingsSync.ts）：那套判新旧靠「这次读有没有跨过本页的写」「谁先发出」，一笔无关
// 字段的保存挂住就能把档位的追平一直堵着，请求到达乱序时还会把旧档当成新的。档位有自己的修订号
// （RetroStatus.modeRevision，服务端跟档位在同一个事务里写、同一个事务里读），这里只认修订号更大的那份：
//   · 读（GET /retro/status）和改（PUT /retro/mode 的回执）都交上来一份 {mode, modeRevision}，谁先回来都一样；
//   · 改档的请求在这里排成一条队，按点的先后发；队里还有没落地的，就显示最后点的那一档；
//   · 队清空了就显示确认过的那份 —— 最后一笔的回执已经带回了包含它的修订号，不会闪回旧档；没存上提示一声，
//     显示自然落回服务端那一档。
import type { RetroMode, RetroStatus } from "@navi/shared/retro";
import { retroApi } from "./retroApi.ts";

let confirmed: { mode: RetroMode; revision: number } | null = null;
let chosen: RetroMode | null = null;
let writing = 0;
let queue: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };

/** 交上来一份读到的档位；修订号不比已知的大就不算数。 */
export function noteRetroStatus(status: Pick<RetroStatus, "mode" | "modeRevision">): void {
  if (confirmed && status.modeRevision <= confirmed.revision) return;
  confirmed = { mode: status.mode, revision: status.modeRevision };
  emit();
}

/** 眼下该显示哪一档；还没读到过是 null。 */
export function shownRetroMode(): RetroMode | null {
  return (writing > 0 ? chosen : null) ?? confirmed?.mode ?? null;
}

export function onRetroModeChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 切到这一档。跟眼下显示的一样就不再排一笔。 */
export function chooseRetroMode(next: RetroMode, notify: (message: string) => void): Promise<void> {
  if (next === shownRetroMode()) return Promise.resolve();
  chosen = next;
  writing += 1;
  emit();
  const run = queue
    .then(async () => {
      try {
        noteRetroStatus(await retroApi.setMode(next));
      } catch (error) {
        notify(error instanceof Error ? `整理档位没存上：${error.message}` : "整理档位没存上");
      }
    })
    .finally(() => {
      writing -= 1;
      if (writing === 0) chosen = null;
      emit();
    });
  queue = run;
  return run;
}
