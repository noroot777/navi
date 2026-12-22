// 重启之后「那句话到底送到没有」的唯一证据：任务会话里有一条**后端代写**、`eventKey` 正好是这一次投递凭据的
// 用户回合。正文不算数 —— 真人追问、别的系统输入都可能提到同样的字。
import { existsSync, readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { db } from "./db/index.js";
import { sessions } from "./db/schema.js";
import { sessionTranscriptPath, TURN_SENTINEL } from "./transcript.js";

export async function wasDelivered(taskId: string, deliveryKey: string): Promise<boolean> {
  const rows = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.taskId, taskId));
  return rows.some(({ id }) => deliveredIn(sessionTranscriptPath(taskId, id), deliveryKey));
}

function deliveredIn(transcript: string, deliveryKey: string): boolean {
  if (!existsSync(transcript)) return false;
  return readFileSync(transcript, "utf8").split(TURN_SENTINEL).some((chunk) => {
    try {
      const turn = JSON.parse(chunk.split("\n")[0]!) as { t?: string; by?: string; eventKey?: string };
      return turn.t === "user" && turn.by === "system" && turn.eventKey === deliveryKey;
    } catch { return false; }
  });
}
