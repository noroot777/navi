// Bot 回合里读写范围变窄时停下（executors/write-confine.ts 文件头最后一段）。
//
// 沙箱规则在 CLI 起来的那一刻定死，中途换不了；能做的只有持有者自己有界地复核：每一轮起跑时记下这一轮的范围
// （bot/turn.ts），设置改了当场、其余来源（主人在项目里的成员身份、项目改路径或新建在开口里）每 15 秒复核一次，
// 范围比起跑时窄了就停掉这一轮 —— 这一轮的用户输入已经答到一半也停：看不见了就是看不见了。下一轮按新的范围起。
// 变宽不打断（下一轮自然带上）。
import { isWithin, readScope, type WriteConfinement } from "../executors/write-confine.js";
import { stopTask } from "../runs.js";
import { alertLine, appendTaskTimeline } from "../task-timeline.js";
import { botConfinement } from "./confine.js";
import { botOfTask } from "./registry.js";

const SWEEP_MS = 15_000;

/** 每个 Bot 对话最近一轮起跑时的范围。一个 Bot 一条，下一轮起跑覆盖；停不到（还没起进程）就留着下次再停。 */
const turnScopes = new Map<string, WriteConfinement>();

export function rememberTurnScope(taskId: string, confine: WriteConfinement): void {
  turnScopes.set(taskId, confine);
}

/** 新范围比起跑时窄了没有：少了一个开口，或者某个开口里新多了一处拒读。 */
export function scopeNarrowed(before: WriteConfinement, after: WriteConfinement): boolean {
  const was = readScope(before);
  const now = readScope(after);
  const opened = [was.root, ...was.dirs, ...was.files];
  const stillOpen = new Set([now.root, ...now.dirs, ...now.files]);
  if (opened.some((path) => !stillOpen.has(path))) return true;
  const denied = new Set(was.denied);
  return now.denied.some((path) => !denied.has(path) && opened.some((open) => isWithin(open, path)));
}

/** 复核一遍在跑的 Bot 回合。 */
export async function sweepBotScopes(): Promise<void> {
  for (const [taskId, before] of [...turnScopes]) {
    const bot = await botOfTask(taskId);
    if (!bot) {
      turnScopes.delete(taskId);
      stopTask(taskId);
      continue;
    }
    if (!scopeNarrowed(before, await botConfinement(bot))) continue;
    if (!stopTask(taskId)) continue;
    turnScopes.delete(taskId);
    await appendTaskTimeline(taskId, alertLine("Bot 能读的范围变窄了，这一轮已停下；下一轮按新的范围起。")).catch(() => false);
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startBotScopeWatch(): void {
  if (timer) return;
  timer = setInterval(() => void sweepBotScopes().catch((error) => console.error("[navi] 复核 Bot 回合范围出错", error)), SWEEP_MS);
  timer.unref?.();
}
