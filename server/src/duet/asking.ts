// 拿人说的那一句去问讨论者：欠账上怎么记（怎么送见 launch.ts）。
//
// 收下了就了结（heard-lines.ts）；没确认收下，这一轮结束时就停在「等用户定」（pending-note.ts），没有谁会再自己去问。
// 以前问过它、说不清收没收到的，不因为这一次明确没送到、或者压根没起来就变成「没问过」：每一步都带着它原先那一笔走。
import { recordUserTurn, type UserLine } from "./heard-lines.js";
import type { TurnLaunch } from "./launch.js";
import { markAsking, pendingGateNote, unmarkAsking } from "./pending-note.js";

export async function askNote(
  taskId: string, said: Pick<UserLine, "round" | "text" | "kind" | "target">, edge: Pick<TurnLaunch, "hold" | "begun"> = {},
): Promise<TurnLaunch & { delivered: () => Promise<void> }> {
  const note = await pendingGateNote(taskId);
  let begun = false;
  let told = false;
  return {
    asking: note ? () => markAsking(taskId, note) : undefined,
    hold: async () => begun ? null : await edge.hold?.() ?? null, // 起来过就是一场在跑的讨论，停不停看撤回标记
    begun: async () => {
      if (begun) return;
      begun = true;
      await edge.begun?.();
    },
    delivered: async () => {
      if (told) return;
      told = true;
      await recordUserTurn(taskId, { ...said, noteId: note?.id });
    },
    unasked: async () => { if (note) await unmarkAsking(taskId, note); },
  };
}
