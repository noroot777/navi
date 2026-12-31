// 同一句话只收一次：发话的一方给每一句带一把凭据（TaskReplyBody.clientKey），断在路上再发时原样带上。
//
// 「先查一下到了没有，没到再发」在发的那一头做不严：查完到重发之间，原来那一条可能正在路上、随后才到。
// 所以在收的这一头认：同一条任务、同一个人、同一把凭据，从收下、排着到进了会话，只收一次；再来的不执行，
// 把上回的结果交回去。当场送、排队、定时、等任务完成、斜杠命令都走这里（task-reply.ts 的入口）。
//
// 认得出「收过」靠两样，都在库里，跨得过重启：
//  · 那句话自己的行（scheduled_messages.client_key）。它就是「收下」那一笔写的，发出去、取消了也还在；
//  · 请求回执（request_receipts，借它的一行，号里带冒号，跟请求号撞不上）。斜杠命令不落行，凭它，所以它那一行不过期；它还记着上回答的
//    原话。没收下的（非 2xx、抛错）不占凭据，改好了照样能再发。
// 同一把凭据的几次请求在本进程里排队：一份库只有一个 Navi 在用（singleton.ts），这样就没有缝。
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { AgentType, ScheduledMessage } from "@navi/shared";
import type { Context } from "hono";
import { createHash } from "node:crypto";
import { actorOf, ownerIdOf } from "./auth/context.js";
import { db } from "./db/index.js";
import { scheduledMessages } from "./db/schema.js";
import { neverWaited } from "./delivery-fence.js";
import { answerReceipt, beginReceipt, dropReceipt, loadReceipt } from "./request-receipts.js";

type Row = typeof scheduledMessages.$inferSelect;

const running = new Map<string, Promise<void>>();
const replyPath = (taskId: string) => `/api/tasks/${taskId}/reply`;

/** 删任务时一起删：不过期的那些没有别人收。 */
export const dropReplyReceipts = (taskId: string) => db.run(sql`DELETE FROM request_receipts WHERE path = ${replyPath(taskId)} AND keep = 1`);

export function toScheduledMessage(r: Row): ScheduledMessage {
  return {
    ...r,
    attachments: JSON.parse(r.attachments),
    agent: (r.agent as AgentType) ?? null,
    // 界面要能看出这条归不归用户的对话框管（见 shared/src/schedule.ts）。
    sessionRole: (r.sessionRole as ScheduledMessage["sessionRole"]) ?? null,
    mode: r.mode as ScheduledMessage["mode"],
    status: r.status as ScheduledMessage["status"],
  };
}

export async function replyOnce(
  c: Context,
  said: { taskId: string; key: string; text: string; attachments: string[] },
  accept: () => Promise<Response>,
): Promise<Response> {
  const owner = ownerIdOf(actorOf(c));
  const id = `reply:${said.taskId}:${owner ?? ""}:${said.key}`;
  const content = createHash("sha256").update(JSON.stringify([said.text, said.attachments])).digest("hex");
  for (let earlier = running.get(id); earlier; earlier = running.get(id)) await earlier;
  let release!: () => void;
  running.set(id, new Promise<void>((resolve) => { release = resolve; }));
  try {
    const [stored, row] = await Promise.all([loadReceipt(id), acceptedRow(said.taskId, owner, said.key)]);
    if (stored && stored.fingerprint !== content) return c.json({ error: "这把凭据已经用在另一句话上，这句没有发" }, 409);
    if (stored?.status != null) {
      const before = JSON.parse(stored.body!) as Record<string, unknown>;
      return c.json(before.message && row ? { ...before, message: toScheduledMessage(row) } : before, stored.status as 200);
    }
    if (row) {
      // 收下了，答复没来得及记（服务恰好停在那一下），或者回执过了保留期。
      return c.json(row.status === "sent" || neverWaited(row) ? { started: true } : { scheduled: true, message: toScheduledMessage(row) }, 202);
    }
    // 一句话收下了一定有行；斜杠命令没有，执行到一半服务停了就说不准。照实说一回，人看过了还要发就照发。
    const command = said.text.startsWith("/");
    if (stored && command) {
      await dropReceipt(id);
      return c.json({ error: "上回发这条命令时 Navi 正好停了，不确定执行了没有。先看看会话，要再执行就再发一次", outcome: "unknown" }, 409);
    }
    await beginReceipt(id, content, "POST", replyPath(said.taskId), command);
    let response: Response;
    try { response = await accept(); } catch (error) {
      await dropReceipt(id);
      throw error;
    }
    if (!response.ok) await dropReceipt(id);
    else {
      try { await answerReceipt(id, response.status, "application/json", await response.clone().text()); } catch (error) {
        console.warn(`[navi] 回复的回执没记下（${said.taskId}）:`, error);
      }
    }
    return response;
  } finally {
    running.delete(id);
    release();
  }
}

async function acceptedRow(taskId: string, owner: string | null, key: string): Promise<Row | null> {
  return (await db.select().from(scheduledMessages).where(and(
    eq(scheduledMessages.taskId, taskId), eq(scheduledMessages.clientKey, key),
    owner === null ? isNull(scheduledMessages.ownerUserId) : eq(scheduledMessages.ownerUserId, owner),
  )).orderBy(asc(scheduledMessages.createdAt)).limit(1)).at(0) ?? null;
}
