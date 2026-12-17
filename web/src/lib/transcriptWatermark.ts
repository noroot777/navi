import type { Session } from "@navi/shared";

/**
 * 一份会话快照里最后一个收了口的回合是什么时刻（`Session.turnEnds`，跟服务端回合账 `session_turns.ended_at` 同一个值）；
 * 一个都没收口是 null。useConversation 拿**整份读下来的那一版正文**配的那份快照算它，于是它说的是「正文已经摆到哪一轮」——
 * 想知道「人有没有看到某一轮」的（Bot 头像的未读，bot/useBotUnread.ts）认它，不认别处给的「最新一轮」。
 */
export function transcriptWatermark(sessions: readonly Pick<Session, "turnEnds">[]): string | null {
  let latest: string | null = null;
  let latestMs = -Infinity;
  for (const session of sessions) {
    for (const ended of Object.values(session.turnEnds ?? {})) {
      const ms = ended ? Date.parse(ended) : NaN;
      if (Number.isFinite(ms) && ms > latestMs) {
        latest = ended;
        latestMs = ms;
      }
    }
  }
  return latest;
}
