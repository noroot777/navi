// 飞书单聊 = 和一个 Bot 说话（docs/bots.md §9）：这句话以本人的身份发进那个 Bot 的对话（就是回复它那条对话任务，
// Bot 在忙就照网页上一样进待发送、轮到再送），Bot 答完把这一轮的回复发回飞书。网页上看到的是同一条对话。
// 交给哪个 Bot 见 dm-bot.ts；一个 Bot 都没有就回一句先去建。
//
// 对话任务没有「这一句答完了」的事件，只能轮询：每 2 秒看一眼还在等回复的那几句（没有在等的就不看）。发出去那一刻
// 记在 im_inbound.detail（BotWait），重启后照样接着等。认回复按会话记录：发出之后、正文对得上的那一句用户发言，
// 到下一句发言（用户的或系统唤醒的）之前 Bot 说的话就是这一句的回复；对话停下来或下一句已经开始了才算说完。
// 几句话排在一起被一轮答掉时，它们认到的是同一句发言，回复按那一句只发一次（同一个 subject）。
//
// 回复带着 navi 里的东西：按这句话进来那一刻的来源盖下 Bot 的授权（scope.ts bot、requestScope），出口按它现核
// （还是那一次绑定、Bot 还在、还归他）。发不进去、等不到、被撤回这几句说明按他这次操作的结局（reply）发。
import { readFile } from "node:fs/promises";
import { and, desc, eq, gte } from "drizzle-orm";
import { parseSessionOutput, type ConvSeg } from "@navi/shared/session-output";
import { db } from "../db/index.js";
import { imInbound } from "../db/schema-im.js";
import { scheduledMessages, sessions, tasks } from "../db/schema.js";
import { botOfTask, type BotRow } from "../bot/registry.js";
import { readableRunPath, sessionTranscriptPath } from "../transcript.js";
import { now } from "../util.js";
import { failureOf, taskPath, type NaviClient } from "./navi-client.js";
import { ownerKeyOf } from "./binding.js";
import type { CommandRunner, InboundContext } from "./commands.js";
import { dmBotOf } from "./dm-bot.js";
import { readOptions } from "./meta.js";
import type { Destination } from "./outbox.js";
import { originOfScope, SYSTEM_SCOPE, type OutboxScope } from "./scope.js";
import { scrubText } from "./scrub.js";

const POLL_MS = 2_000;
const REPLY_TIMEOUT_MS = 20 * 60_000;
/** 发回飞书的回复最多这么长，再长的看 Navi。 */
const REPLY_MAX = 3_000;
export const NO_BOT = "先在 Navi 里建一个 Bot，单聊里的话会交给它。";

/** 发出去那一刻（im_inbound.detail）。message = Bot 在忙、进了待发送的那一条；text = 发出去的正文，认发言用。 */
export interface BotWait { at: string; message: string | null; text: string }

/** Bot 对这一句的回复。closed = 下一句发言已经开始了（这一句的回复不会再长）。 */
interface BotReply { subject: string; text: string; closed: boolean }

export const botLink = (base: string | null, bot: Pick<BotRow, "id">) => base ? `${base}/?bot=${encodeURIComponent(bot.id)}` : null;

export class BotRelay {
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;

  constructor(private readonly deps: { appId: string; navi: NaviClient; commands: CommandRunner }) {}

  start(): void {
    this.timer = setInterval(() => void this.poll(), POLL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * 把一句话发给这个人单聊交给的 Bot。返回 false = 没发进去（已回过一句说明）。
   * 发之前先记 dispatching：回复接口不按消息 id 判重，重启后不能照原文再发一遍（inbound.ts 顶部）。
   */
  async post(ctx: InboundContext, inboundId: string, text: string, paths: string[]): Promise<boolean> {
    const bot = await dmBotOf(ownerKeyOf(ctx.binding.userId));
    if (!bot) {
      await this.deps.commands.say(ctx, NO_BOT, SYSTEM_SCOPE);
      await this.mark(inboundId, { kind: "bot", state: "failed", detail: "no_bot" });
      return false;
    }
    const scope = this.deps.commands.scoped(ctx, { kind: "bot", botId: bot.id });
    const at = now();
    await this.mark(inboundId, { kind: "bot", taskId: bot.taskId, state: "dispatching", scope: JSON.stringify(scope) });
    const sent = await this.deps.navi.post<{ scheduled?: boolean; message?: { id?: string } }>(ctx.principal, taskPath(bot.taskId, "/reply"), {
      text, ...(paths.length ? { attachments: paths } : {}),
    });
    if (!sent.ok && failureOf(sent) !== "transient") {
      await this.deps.commands.say(ctx, `没能发给 Bot：${scrubText(sent.error, 300)}`, await this.deps.commands.answered(ctx, { projectId: bot.projectId }));
      await this.mark(inboundId, { state: "failed", detail: sent.error });
      return false;
    }
    // 5xx、没调通：可能已经发进去了。照常等，等到了就发回来，等不到到点说一声。
    if (!sent.ok) {
      await this.deps.commands.say(ctx, `不确定这句发进 Navi 没有（${scrubText(sent.error, 120)}）：有回复会照常发回来，一直没动静就去 Navi 里看一眼。`,
        await this.deps.commands.answered(ctx, { projectId: bot.projectId }));
    }
    const wait: BotWait = { at, message: sent.ok && sent.data.scheduled ? sent.data.message?.id ?? null : null, text: text.trim() };
    await this.mark(inboundId, { state: "sent", detail: JSON.stringify(wait) });
    return true;
  }

  private async mark(inboundId: string, patch: Partial<typeof imInbound.$inferInsert>): Promise<void> {
    await db.update(imInbound).set({ ...patch, updatedAt: now() }).where(eq(imInbound.id, inboundId));
  }

  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const waiting = await db.select().from(imInbound).where(and(
        eq(imInbound.appId, this.deps.appId), eq(imInbound.kind, "bot"), eq(imInbound.state, "sent"),
      ));
      // 一行出错（detail 坏了、读会话失败）只跳过它自己：没有排序，坏行每圈都可能排第一个，整圈中断会把后面在等的全饿死。
      for (const row of waiting) {
        await this.check(row).catch((error) => console.error(`[navi] 飞书 Bot 回复 ${row.id} 没处理成:`, error));
      }
    } catch (error) {
      console.error("[navi] 飞书 Bot 回复轮询出错:", error);
    } finally {
      this.polling = false;
    }
  }

  private async check(row: typeof imInbound.$inferSelect): Promise<void> {
    if (!row.taskId || !row.openId || !row.detail) return;
    const wait = JSON.parse(row.detail) as BotWait;
    const dest: Destination = { receiveType: "open_id", receiveId: row.openId, recipientOpenId: row.openId };
    const messageId = row.id.replace(/^msg:/, "");
    // 没记来源的（post 先记来源再标 sent，正常不会出现）不能当 system 照发：Bot 的回复是 navi 里的内容。
    // 按「没记下是哪一次请求」处理，出口一律换成固定说明。
    const scope: OutboxScope = row.scope ? JSON.parse(row.scope) as OutboxScope : { kind: "reply", projectId: null, bound: "" };
    const bot = await botOfTask(row.taskId);
    // 说明句按发出那一刻的来源（就是 Bot 授权里记着的那份实例）：等回复的这段时间里解绑、换绑都不算数。
    const notice = async (text: string) => {
      await this.deps.commands.say({ messageId, dest }, text,
        await this.deps.commands.answered({ origin: originOfScope(scope, row.openId!) }, { projectId: bot?.projectId ?? null }), { subject: `relay:${row.id}` });
      await this.mark(row.id, { state: "replied" });
    };
    if (!bot) return notice("这个 Bot 已经删掉了，这句没有回复。");
    const timedOut = Date.parse(wait.at) + REPLY_TIMEOUT_MS < Date.now();
    if (wait.message) {
      const pending = (await db.select({ status: scheduledMessages.status }).from(scheduledMessages).where(eq(scheduledMessages.id, wait.message))).at(0);
      if (!pending || pending.status === "canceled") return notice("这句在 Navi 里被撤回了，没有发给 Bot。");
      if (pending.status !== "sent" && !timedOut) return;
    }
    const task = (await db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, bot.taskId))).at(0);
    const busy = task?.status === "running" || task?.status === "queued";
    // 对话在跑也要读：在跑的可能已经是下一句了，这一句的回复早说完了（closed），不用等整段对话停下来。
    const reply = await replyTo(bot.taskId, wait);
    if (!reply) return timedOut ? notice("等了 20 分钟没等到 Bot 回复，去 Navi 里看看吧。") : undefined;
    if (busy && !reply.closed && !timedOut) return;
    const base = (await readOptions()).publicBaseUrl;
    const link = botLink(base, bot);
    const full = reply.text.trim() || "（这一轮没有回复正文）";
    const text = full.length > REPLY_MAX ? `${full.slice(0, REPLY_MAX)}…\n\n${link ? `完整回复：${link}` : "完整回复在 Navi 里。"}` : full;
    // 先把回复入队、再记结局：中间退出，下一圈还会再看这一行，同一个 subject 的回复入不了第二次。
    await this.deps.commands.say({ messageId, dest }, text, scope, { subject: reply.subject });
    await this.mark(row.id, { state: "replied" });
  }
}

/**
 * 在 Bot 的对话记录里找这一句和它引出的回复；还没找到（还排着、回合还没起来）返回 null。只读发出之后还有回合开过的
 * 会话（换过执行器的对话有好几条会话）。
 */
async function replyTo(taskId: string, wait: BotWait): Promise<BotReply | null> {
  const rows = await db.select({ id: sessions.id }).from(sessions)
    .where(and(eq(sessions.taskId, taskId), gte(sessions.turnStartedAt, wait.at)))
    .orderBy(desc(sessions.turnStartedAt));
  for (const session of rows) {
    let raw: string;
    try {
      raw = await readFile(readableRunPath(sessionTranscriptPath(taskId, session.id)), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const found = replyIn(parseSessionOutput(raw), wait);
    if (found) return { ...found, subject: `bot:${session.id}:${found.subject}` };
  }
  return null;
}

/** 一条会话里：发出之后、正文对得上的那句用户发言，和它到下一句发言之前 Bot 说的话。 */
export function replyIn(segs: ConvSeg[], wait: BotWait): BotReply | null {
  const head = wait.text.slice(0, 200);
  const start = segs.findIndex((seg) => seg.kind === "user" && !seg.bySystem && !!seg.at && seg.at >= wait.at
    && (!head || seg.text.includes(head)));
  if (start < 0) return null;
  const said: string[] = [];
  let closed = false;
  for (const seg of segs.slice(start + 1)) {
    if (seg.kind === "user") { closed = true; break; }
    if (seg.kind === "agent" && seg.text.trim()) said.push(seg.text.trim());
  }
  return { subject: segs[start]!.at!, text: said.join("\n\n"), closed };
}
