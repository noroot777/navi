import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { eq } from "drizzle-orm";
import type { AgentType } from "@navi/shared";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { sessions } from "../db/schema.js";
import { RUNS_DIR } from "../paths.js";
import { appendSessionTrace, writeRunError } from "../transcript.js";

// 没有进程可送的时候,把一条系统说明写进最近一条调度台会话的 .md(刷新后仍可见)
// 并广播(实时可见)—— 只弹一个 toast 不算数,用户刷新后必须还看得见发生过什么。
//
// 尽力而为,**从不抛**:要说明的那件事已经定了,说明写不写得成不改变它。返回值 = 有没有写进会话。
export async function noteToLead(taskId: string, message: string): Promise<boolean> {
  let last: typeof sessions.$inferSelect | undefined;
  let written = false;
  try {
    last = (await db.select().from(sessions).where(eq(sessions.taskId, taskId)))
      .filter((s) => s.role === "lead")
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .at(0);
    if (last) {
      const out = createWriteStream(join(RUNS_DIR, taskId, `${last.id}.md`), { flags: "a" });
      const done = finished(out);
      writeRunError(out, message);
      out.end();
      await done;
      appendSessionTrace(taskId, last.id, last.turnStartedAt ?? last.startedAt, { kind: "error", message });
      written = true;
    }
  } catch (error) {
    console.error(`[navi] 说明没能写进调度台会话(${taskId}):${message}`, error);
  }
  bus.publish({
    type: "agent.event",
    taskId,
    sessionId: last?.id ?? "",
    role: "lead",
    agentType: (last?.agentType as AgentType) ?? "claude",
    event: { kind: "error", message },
  });
  return written;
}
