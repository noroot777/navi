// 拿人说的那一句去问讨论者，从起跑到这一轮有结局，欠账上怎么记。
//
// 结局有四种，差别全在「接下来谁能再问一遍」：
//   told     讨论者收下了：了结（heard-lines.ts）；
//   refused  确证没收下：没问过，自己接着送（pending-note.ts closeAsking）；
//   unasked  CLI 压根没起来：同上；
//   unsure   交出去了、说不上来收没收到（那一轮断了、没答，都证明不了没收到）：再问一遍可能就是第二遍，留给用户定。
// 说不上来的事后还可能有定论：迟到的收下照样了结，迟到的拒收改回「没问过」。所以每一次问都有自己的编号，迟到的那一下
// 只改得动它自己那一次留下的记号，碰不到用户后来又问的那一次。
import { recordUserTurn, type UserLine } from "./heard-lines.js";
import type { TurnLaunch } from "./launch.js";
import { closeAsking, markAsking, newAttempt, pendingGateNote } from "./pending-note.js";

export async function askNote(
  taskId: string, said: Pick<UserLine, "round" | "text" | "kind" | "target">, edge: Pick<TurnLaunch, "hold" | "begun">,
): Promise<{ launch: TurnLaunch; close: () => Promise<void> }> {
  const note = await pendingGateNote(taskId);
  const attempt = newAttempt();
  const automatic = !!edge.hold; // 没人点、自己接着送的那一次才要问「还准不准起」
  const asking = note && (automatic ? note : { ...note, resend: undefined });
  let fate: "unasked" | "unsure" | "refused" | "told" = "unasked";
  let closed = false;
  const close = async () => {
    closed = true;
    // 上一次就说不上来、这一次又没起来：还是说不上来。
    const unsure = fate === "unsure" || (fate === "unasked" && note?.asked === "unsure");
    if (asking && fate !== "told") await closeAsking(taskId, asking, attempt, unsure);
  };
  return {
    close,
    launch: {
      noteId: note?.id,
      asking: note ? () => markAsking(taskId, note.id, attempt, automatic) : undefined,
      hold: edge.hold,
      begun: async () => { fate = "unsure"; await edge.begun?.(); },
      delivered: async () => {
        if (fate === "told") return;
        fate = "told";
        await recordUserTurn(taskId, { ...said, noteId: note?.id });
      },
      refused: async () => {
        if (fate !== "unsure") return;
        fate = "refused";
        if (closed) await close();
      },
    },
  };
}
