// 飞书单聊 = 和一个 Bot 说话（docs/bots.md §9）：这句话以本人的身份发进那个 Bot 的对话（就是回复它那条对话任务，
// Bot 在忙就照网页上一样进待发送、轮到再送），Bot 答完把这一轮的回复发回飞书。网页上看到的是同一条对话。
// 交给哪个 Bot 见 dm-bot.ts；一个 Bot 都没有就回一句先去建。
//
// 对话任务没有「这一句答完了」的事件，只能轮询：每 2 秒看一眼还在等回复的那几句（没有在等的就不看）。发出去那一刻
// 记在 im_inbound.detail（BotWait），重启后照样接着等。
//
// 认回复按**身份**，不按正文和时刻：发的时候带一把凭据（回复接口的 clientKey，= 这条飞书消息的 id），哪条路送达
// 都落在会话里那条用户发言上 —— 当场投递记在 clientKey，排进待发送的随消息存下（scheduled_messages.client_key）、
// 投递时记在 clientKeys（task-reply.ts）。两句一模一样的话、只发了图、网页上恰好说了相近的话，都认不错。
// 从那条发言到下一句发言（用户的或系统唤醒的）之前 Bot 说的话就是这一句的回复；对话停下来或下一句已经开始了
// 才算说完。几句排着队被合进同一轮时它们认到的是同一条发言，回复按那一条只发一次（同一个 subject）。
//
// 去哪条会话里找也只按凭据，不按时间挑：Bot 的对话所有会话都找（引导进一个早就开始的回合、随后又换了执行器，
// 收下这句的那条会话既不是最新的、起点也早于发出时刻）。每份会话记录按大小和修改时刻记下里面有哪些凭据
// （KeyIndex），没变过的不重读。发回去的那条按发言的身份去重（会话 + 这条记录的号），不按发言时刻 ——
// 同一毫秒的两条发言照样是两条。
//
// 时限只管「发出去了却一直没被收下」（发送那一下结局不明、其实没进去）：还排在待发送里的、已经在答的都接着等，
// 排队再久、答得再久，答完照样发回来。
//
// 回复带着 navi 里的东西：按这句话进来那一刻的来源盖下 Bot 的授权（scope.ts bot、requestScope），出口按它现核
// （还是那一次绑定、Bot 还在、还归他）。发不进去、等不到、被撤回这几句说明按他这次操作的结局（reply）发。
import { readFile, stat } from "node:fs/promises";
import { and, desc, eq } from "drizzle-orm";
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
import { withOwnMachine } from "../hub-local/feishu-link.js";
import { readOptions } from "./meta.js";
import type { Destination } from "./outbox.js";
import { originOfScope, SYSTEM_SCOPE, type OutboxScope } from "./scope.js";
import { scrubText } from "./scrub.js";

const POLL_MS = 2_000;
/** 发出去（或从待发送里送出去）这么久还没被任何一轮收下：当它没进去。 */
const LANDING_TIMEOUT_MS = 20 * 60_000;
/** 发回飞书的回复最多这么长，再长的看 Navi。 */
const REPLY_MAX = 3_000;
export const NO_BOT = "先在 Navi 里建一个 Bot，单聊里的话会交给它。";

/** 发出去那一刻（im_inbound.detail）。key = 随这一句发出去的凭据（回复接口的 clientKey）。 */
export interface BotWait { at: string; key: string }

/** 随这一句发给 Bot 的凭据：飞书消息 id 本身就唯一，重办同一条消息也是同一把。 */
export const botClientKey = (inboundId: string) => `feishu:${inboundId}`;

/** Bot 对这一句的回复。closed = 下一句发言已经开始了（这一句的回复不会再长）。 */
interface BotReply { subject: string; text: string; closed: boolean }

/** 一份会话记录里出现过的凭据，按读它那一刻的大小和修改时刻记；文件变了就重读。 */
type KeyIndex = Map<string, { size: number; mtimeMs: number; keys: Set<string> }>;

export const botLink = (base: string | null, bot: Pick<BotRow, "id">) => base ? withOwnMachine(base, `${base}/?bot=${encodeURIComponent(bot.id)}`) : null;

export class BotRelay {
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private readonly seen: KeyIndex = new Map();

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
    const key = botClientKey(inboundId);
    const sent = await this.deps.navi.post(ctx.principal, taskPath(bot.taskId, "/reply"), {
      text, clientKey: key, ...(paths.length ? { attachments: paths } : {}),
    });
    if (!sent.ok && failureOf(sent) !== "transient") {
      await this.deps.commands.say(ctx, `没能发给 Bot：${scrubText(sent.error, 300)}`, await this.deps.commands.answered(ctx, { projectId: bot.projectId }));
      await this.mark(inboundId, { state: "failed", detail: sent.error });
      return false;
    }
    // 5xx、没调通：可能已经发进去了。照常等，凭据认得出它就发回来；一直认不出（其实没进去）到点说一声。
    if (!sent.ok) {
      await this.deps.commands.say(ctx, `不确定这句发进 Navi 没有（${scrubText(sent.error, 120)}）：有回复会照常发回来，一直没动静就去 Navi 里看一眼。`,
        await this.deps.commands.answered(ctx, { projectId: bot.projectId }));
    }
    const wait: BotWait = { at, key };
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
    if (!wait.key) return notice("认不出这句是 Bot 的哪一轮收下的，去 Navi 里看吧。");
    // 排进了待发送：撤回了就说一声，还排着就接着等（排多久都等，轮到了照常答）。
    const queued = (await db.select({ status: scheduledMessages.status, sentAt: scheduledMessages.sentAt }).from(scheduledMessages)
      .where(and(eq(scheduledMessages.taskId, bot.taskId), eq(scheduledMessages.clientKey, wait.key)))
      .orderBy(desc(scheduledMessages.createdAt)).limit(1)).at(0);
    if (queued?.status === "canceled") return notice("这句在 Navi 里被撤回了，没有发给 Bot。");
    if (queued?.status === "pending") return;
    const reply = await replyTo(bot.taskId, wait.key, this.seen);
    if (!reply) {
      // 从排队里送出去的，从送出那一刻算；当场投递的从发出那一刻算。
      const since = Date.parse(queued?.sentAt ?? wait.at);
      return since + LANDING_TIMEOUT_MS < Date.now()
        ? notice("这句好像没发进 Navi（等了 20 分钟都没被 Bot 收下），去 Navi 里看看吧。")
        : undefined;
    }
    // 对话在跑也要读：在跑的可能已经是下一句了，这一句的回复早说完了（closed），不用等整段对话停下来。
    if (!reply.closed) {
      const task = (await db.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, bot.taskId))).at(0);
      if (task?.status === "running" || task?.status === "queued") return;
    }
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
 * 在 Bot 的对话记录里找收下这一句的那条发言和它引出的回复；还没找到（还没送进去）返回 null。所有会话都找，
 * 新的先找；记得某份记录里没有这把凭据、而它之后没变过，就不再读它。
 */
async function replyTo(taskId: string, key: string, seen: KeyIndex): Promise<BotReply | null> {
  const rows = await db.select({ id: sessions.id }).from(sessions)
    .where(eq(sessions.taskId, taskId)).orderBy(desc(sessions.turnStartedAt));
  for (const session of rows) {
    const path = readableRunPath(sessionTranscriptPath(taskId, session.id));
    try {
      const file = await stat(path);
      const known = seen.get(path);
      if (known && known.size === file.size && known.mtimeMs === file.mtimeMs && !known.keys.has(key)) continue;
      const segs = parseSessionOutput(await readFile(path, "utf8"));
      seen.set(path, { size: file.size, mtimeMs: file.mtimeMs, keys: new Set(segs.flatMap(keysOf)) });
      const found = replyIn(segs, key);
      if (found) return { ...found, subject: `bot:${session.id}:${found.subject}` };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return null;
}

/** 一条用户发言带着的凭据：当场投递的那一把 + 从待发送合进来的那几把。 */
function keysOf(seg: ConvSeg): string[] {
  return seg.kind === "user" ? [...(seg.clientKey ? [seg.clientKey] : []), ...(seg.clientKeys ?? [])] : [];
}

/**
 * 一条会话里：带着这把凭据的那条用户发言，和它到下一句发言之前 Bot 说的话。subject 是这条发言的身份
 * （记录号；升级前没号的记录用它带的全部凭据）：合进同一条发言的几句共用它，别的发言一定不同。
 */
export function replyIn(segs: ConvSeg[], key: string): BotReply | null {
  const start = segs.findIndex((seg) => keysOf(seg).includes(key));
  if (start < 0) return null;
  const said: string[] = [];
  let closed = false;
  for (const seg of segs.slice(start + 1)) {
    if (seg.kind === "user") { closed = true; break; }
    if (seg.kind === "agent" && seg.text.trim()) said.push(seg.text.trim());
  }
  const turn = segs[start]!;
  return { subject: turn.seq !== undefined ? `#${turn.seq}` : keysOf(turn).join(","), text: said.join("\n\n"), closed };
}
