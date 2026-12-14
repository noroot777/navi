// 任务侧聊的回复引擎：收消息、排队、起执行器、落回复、按授权回传主任务。项目群聊和 Navi 助手曾经共用这套引擎，
// 已由 Bot 取代（docs/bots.md §9），这里只服务侧聊。
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { ChatMember, ChatMessage, ChatRoom, ChatTraceEvent } from "@navi/shared/chat";
import { db } from "../db/index.js";
import { chatRooms, chatMessages } from "../db/schema.js";
import { id, now } from "../util.js";
import { invokeChat } from "./execution.js";
import { ChatContextManager } from "./context.js";
import { limitedChatInvoke } from "./invocation-queue.js";
import { ChatTraceLog } from "./trace.js";
import type { ChatContextPolicy } from "./context-format.js";
import { parseSideChatReply } from "./side-prompt.js";
import { verifySideChatReply } from "./side-authorization.js";
import { sideChatParent, settleSideChat, dispatchSideMessage, sideMessageReceipts } from "./side-delivery.js";

export type RoomRow = typeof chatRooms.$inferSelect;
type MessageRow = typeof chatMessages.$inferSelect;
export const toRoom = (row: RoomRow): ChatRoom => ({ id: row.id, projectId: row.projectId, name: row.name, members: JSON.parse(row.members), createdAt: row.createdAt, parentTaskId: row.parentTaskId });
export const toMessage = ({ context: _context, modelReply: _modelReply, notice: _notice, forwardMessageId: _forwardMessageId, trace, ...row }: MessageRow): ChatMessage => ({ ...row, role: row.role as ChatMessage["role"], status: row.status as ChatMessage["status"], ...(trace ? { trace: JSON.parse(trace) as ChatTraceEvent[] } : {}) });

// stop()/recover() 用固定文案覆盖 body 时，把已持久化的降级附注（chat_messages.notice，取得就落库）拼回正文。
// 附注说的是「这一轮没看主会话原文」，不能随覆盖消失；而崩溃/重启后旧进程的闭包已不存在，唯一来源就是这个列。
const withStoredNotice = (text: string | SQL) =>
  sql`${text} || CASE WHEN ${chatMessages.notice} IS NULL THEN ${""} ELSE ${"\n\n"} || ${chatMessages.notice} END`;

const STOPPED = "你已停止侧聊回复，主任务不受影响。已回传的消息仍以回执为准；发送新消息可继续。";

export async function roomMessages(roomId: string) {
  const rows = await db.select().from(chatMessages).where(eq(chatMessages.roomId, roomId)).orderBy(desc(chatMessages.createdAt), desc(chatMessages.id)).limit(500);
  const messages = rows.reverse().map(toMessage);
  await sideMessageReceipts(messages, rows.flatMap((row) => row.forwardMessageId ? [row.forwardMessageId] : []));
  return messages;
}

export class ChatService {
  private active = new Map<string, { roomId: string; memberId: string; abort: AbortController; settled: Promise<unknown> }>();
  private pumping = false;
  private sending = new Map<string, Promise<void>>();
  private stopping = new Set<string>();
  // 正在被删除的侧聊（主任务删除时连带，lifecycle.ts）。`stop()` 只清算「此刻已在跑的」，它返回到真正 DELETE 那一行
  // 之间还有窗口：并发的发送在事务里看到房间还在，插一条 queued 就被 pump 泵起来，这条回复不在刚才 stop 的集合里，
  // 永远等不到 abort，会一路跑完、还往主任务回传，白烧一次执行器。所以闸要在 stop() 之前落下、删完才抬起，把
  // 「不再收新消息、不再泵回复、删房间」关进同一段（见 discard()）。
  private discarded = new Set<string>();
  private invoke: typeof invokeChat;
  private contexts: ChatContextManager;
  constructor(invoke = invokeChat, policy?: ChatContextPolicy) {
    this.invoke = limitedChatInvoke(invoke);
    this.contexts = new ChatContextManager(this.invoke, policy);
  }

  async recover() {
    await db.update(chatMessages).set({ status: "stopped", body: withStoredNotice("服务重启，回复已中断。请重新发送。"), context: null })
      .where(inArray(chatMessages.status, ["queued", "running"]));
    await this.contexts.recover();
  }

  async send(row: RoomRow, body: string, messageId: string, author: string) {
    const previous = this.sending.get(row.id) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(() => this.sendNow(row, body, messageId, author));
    this.sending.set(row.id, pending);
    try { await pending; }
    finally { if (this.sending.get(row.id) === pending) this.sending.delete(row.id); }
  }

  private async sendNow(row: RoomRow, body: string, messageId: string, author: string) {
    if (this.discarded.has(row.id)) throw new Error("侧聊已删除。");
    const existing = (await db.select().from(chatMessages).where(eq(chatMessages.id, messageId))).at(0);
    if (existing) {
      if (existing.roomId !== row.id || existing.role !== "user" || existing.body !== body) throw new Error("消息编号冲突，请刷新后重试。");
      return;
    }
    await sideChatParent(row);
    const busy = await db.select({ id: chatMessages.id }).from(chatMessages).where(and(eq(chatMessages.roomId, row.id), inArray(chatMessages.status, ["queued", "running"]))).limit(1);
    if (busy.length) throw new Error("请等待侧聊回复结束，或先停止回复再发送。");
    const member = toRoom(row).members[0];
    if (!member) throw new Error("侧聊没有可回答的智能体，请重新选择。");
    const { cutoff, tail } = await this.contexts.captureSnapshot(row.id);
    const timestamp = now();
    await db.transaction(async (tx) => {
      if (!(await tx.select({ id: chatRooms.id }).from(chatRooms).where(eq(chatRooms.id, row.id))).length) throw new Error("侧聊已删除。");
      await tx.insert(chatMessages).values({ id: messageId, roomId: row.id, role: "user", author, body, createdAt: timestamp });
      await tx.insert(chatMessages).values({ id: id(), roomId: row.id, role: "agent", memberId: member.id, author: member.name, status: "queued", replyTo: messageId, createdAt: new Date(Date.parse(timestamp) + 1).toISOString(), context: JSON.stringify({ cutoff, tail, source: body, member }) });
    });
    void this.pump();
  }

  async stop(roomId: string) {
    this.stopping.add(roomId);
    try {
      const stopped = await db.update(chatMessages).set({ status: "stopped", body: withStoredNotice(STOPPED), context: null })
        .where(and(eq(chatMessages.roomId, roomId), inArray(chatMessages.status, ["queued", "running"]))).returning({ id: chatMessages.id });
      const contextStopped = this.contexts.stop(roomId);
      for (const message of stopped) this.active.get(message.id)?.abort.abort(new Error("你已停止这次回复。"));
      await contextStopped;
    } finally { this.stopping.delete(roomId); void this.pump(); }
  }

  /**
   * 删掉一场侧聊本身。**删除必须走这里**，别在别处直接 `db.delete(chatRooms)`：闸（`discarded`）要罩住「停回复 → 删房间」
   * 这整段，中途进来的发送会被当场拒掉，泵也不会替它起新回复。原因见 `discarded` 字段上的注释。
   *
   * 闸挡不住**已经在跑**的那一条：它可能早越过了中止检查，正卡在回传主任务的事务前。所以这里等本房间在跑的回复**真正
   * 收尾**再删行——等待期间 stop() 的中止信号已经发出，settleSideChat 在事务里复查中止信号，不会再往主任务回传。
   *
   * 删房间只落 chat_rooms 一行，消息、上下文条目、摘要、整理状态由 `chat_room_contents_deleted` 触发器连带清理；
   * 抬闸后补一次 pump，让别的房间该跑的接着跑。
   */
  async discard(roomId: string) {
    this.discarded.add(roomId);
    try {
      await this.stop(roomId);
      await Promise.all([...this.active.values()].filter((entry) => entry.roomId === roomId).map((entry) => entry.settled));
      await db.delete(chatRooms).where(eq(chatRooms.id, roomId));
    } finally { this.discarded.delete(roomId); void this.pump(); }
  }

  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      const queued = await db.select().from(chatMessages).where(eq(chatMessages.status, "queued")).orderBy(asc(chatMessages.createdAt));
      for (const message of queued) {
        if (this.active.size >= 4) break;
        if (this.stopping.has(message.roomId) || this.discarded.has(message.roomId)) continue;
        if (!message.memberId || [...this.active.values()].some((entry) => entry.roomId === message.roomId && entry.memberId === message.memberId)) continue;
        const abort = new AbortController();
        const entry = { roomId: message.roomId, memberId: message.memberId, abort, settled: Promise.resolve() as Promise<unknown> };
        this.active.set(message.id, entry);
        let completed: ChatMember | undefined;
        // settled 留给 discard()：它要等这一轮真正收尾才能删房间（见 discard 注释）。末尾的
        // catch 让它只会兑现、不会拒绝，等它的人不必自己包 try。
        entry.settled = this.reply(message, abort).then((member) => { completed = member; }).finally(() => {
          this.active.delete(message.id);
          void this.pump();
          if (completed) void this.contexts.prewarm(message.roomId, completed).catch((error) => console.error("[side-chat] background context failed", error));
        }).catch((error) => console.error("[side-chat] reply settlement failed", error));
      }
    } catch (error) {
      console.error("[side-chat] queue failed", error);
    } finally {
      this.pumping = false;
    }
  }

  private async reply(message: MessageRow, abort: AbortController) {
    // 前台回复不设时钟：一轮里装着上下文整理、并发排队、agent 把工具跑完（读代码类的问题动辄几十次工具调用）、
    // 还要加一次回传核验，墙钟长短跟回答有没有进展无关，按时长一刀切砍掉的多是正常干活的回合，而且已产出的内容全丢。
    // 中断只由用户的停止触发。代价是挂死的回合不会自己退出，会一直占着 pump 的 4 个并发位之一，得用户去点停止。
    // 后台预热另有兜底（见 context.ts 的 prewarm），那条路没有能点停止的人。
    //
    // 降级附注与结算结果正交：一取得就写进 chat_messages.notice 持久列（跨进程的唯一来源），无论后面是停止、失败
    // 还是进程崩溃后重启，终态正文都带上它。附注不进 modelReply（上下文取 modelReply，混入会被智能体当对话内容复读）。
    let notice: string | undefined;
    let sideResult: ReturnType<typeof parseSideChatReply> | undefined;
    // 执行过程（见 trace.ts）：边跑边落库，收尾时（含停止/失败）再 flush 一次，最后几步不能只活在内存里。
    let trace: ChatTraceLog | undefined;
    const withNotice = (text: string) => notice ? `${text}\n\n${notice}` : text;
    // 停止竞态的残余窗口：stop() 在 notice 落列之前就把本消息覆盖成停止文案（此时列还是 NULL，withStoredNotice
    // 拼不到），随后本轮的终态更新命中 0 行。已取得的附注不能跟着消失——补写在既有文案之后；body 等值条件保证
    // 并发下只补一次、不覆盖别人的新写入。
    const preserveNotice = async () => {
      if (!notice) return;
      const current = (await db.select().from(chatMessages).where(eq(chatMessages.id, message.id))).at(0);
      if (!current || current.status !== "stopped" || current.body.includes(notice)) return;
      await db.update(chatMessages).set({ body: `${current.body}\n\n${notice}` })
        .where(and(eq(chatMessages.id, message.id), eq(chatMessages.body, current.body)));
    };
    try {
      const claimed = await db.update(chatMessages).set({ status: "running" })
        .where(and(eq(chatMessages.id, message.id), eq(chatMessages.status, "queued"))).returning();
      if (!claimed.length) return;
      abort.signal.throwIfAborted();
      const room = (await db.select().from(chatRooms).where(eq(chatRooms.id, message.roomId))).at(0);
      if (!room || !message.context) throw new Error("侧聊或智能体不存在，请重新选择。");
      const context = JSON.parse(message.context) as { cutoff: number; tail?: string[]; source: string; member: ChatMember };
      const member = context.member;
      await sideChatParent(room);
      // 上下文降级（历史给超长消息让路）不能只留在服务端：正文照给，但得让用户知道这一轮它没看主会话原文。
      // 落列必须和「补 stopped 正文」是同一条 UPDATE：stop() 可能已在附注落列之前把本消息覆盖成不带附注的停止文案。
      // 分两步写、中间进程崩溃的话，附注就永久藏在列里、正文却不可见（toMessage 剥 notice 列）。instr 判重保证与
      // preserveNotice 幂等。
      const prompt = await this.contexts.prepare(room, member, context.cutoff, context.source, abort.signal, context.tail, (text) => { notice = text; });
      if (notice) await db.update(chatMessages).set({
        notice,
        body: sql`CASE WHEN ${chatMessages.status} = ${"stopped"} AND ${chatMessages.body} IS NOT NULL AND instr(${chatMessages.body}, ${notice}) = 0 THEN ${chatMessages.body} || ${"\n\n"} || ${notice} ELSE ${chatMessages.body} END`,
      }).where(eq(chatMessages.id, message.id));
      trace = new ChatTraceLog(message.id);
      const invoked = await this.invoke(member, room.ownerUserId, prompt, abort.signal, room.projectId, { purpose: "side", taskId: room.parentTaskId, onTrace: trace.push });
      sideResult = parseSideChatReply(invoked.text, context.source);
      // 收尾降级说明（超长截断/中途报错/非零退出）和格式降级说明走同一条展示通道：两者都是「正文照给，但这一轮有瑕疵」，
      // 可能同时发生（半截输出往往既不是合法 JSON、又伴着非零退出）。
      if (invoked.degraded) sideResult = { ...sideResult, formatWarning: [invoked.degraded, sideResult.formatWarning].filter(Boolean).join("\n\n") };
      const verified = await verifySideChatReply(sideResult, context.source,
        (prompt, signal) => this.invoke(member, room.ownerUserId, prompt, signal, room.projectId, { purpose: "side-authorization" }), abort.signal);
      const pending = await settleSideChat(room, message.id, verified, notice, abort.signal);
      if (pending) void dispatchSideMessage(pending.id, pending.taskId).catch((error) => console.error("[side-chat] delivery deferred", error));
      await preserveNotice();
      return abort.signal.aborted ? undefined : member;
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).slice(0, 1200);
      // 已经拿到的回答不丢：回传那一步出了错，回答照样落成 done，回传失败的原因挂在 forwardError 上。
      const preserved = !abort.signal.aborted ? sideResult : undefined;
      const updated = await db.update(chatMessages).set({ status: preserved ? "done" : abort.signal.aborted ? "stopped" : "failed", context: null, body: withNotice(preserved ? preserved.reply : reason),
        ...(preserved ? { modelReply: `${preserved.reply}\n[未发送到主任务：${reason}]`, forwardError: reason } : {}),
      })
        .where(and(eq(chatMessages.id, message.id), eq(chatMessages.status, "running"))).returning({ id: chatMessages.id });
      if (!updated.length) await preserveNotice();
    } finally {
      await trace?.flush();
    }
  }
}

export const chatService = new ChatService();
