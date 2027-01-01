// 把系统通知交给绑定的 Hub，由它发到手机上（docs/hub.md 17.1）。只是 system-notify.ts（任务）和 bot/notify.ts（Bot 说完了）
// 的又一个出口：什么时候说、说什么都由那边定，桌面通知推了哪几条，这里就交哪几条，不看有没有网页或客户端开着。
//
//  · 走 Hub 的公网地址发带签名的请求（hub-client.ts），不走隧道：隧道上只有 Hub 能发请求，通知也不该占着隧道、影响它的死活。
//  · 先落库再送：断网、Hub 重启、本机重启之后接着送。从发生起 1 小时还没送到就作废。
//  · 该不该送，连好了、内容要离开这台电脑的那一刻现看，不沿用这一趟开头看到的：那几件事都还没处理（`stands`）、
//    绑的还是这一条、「允许经 Hub 访问」还开着。连接和等答复都可能要好几秒，这中间什么都可能变。
//  · 每条一个号，重送沿用，Hub 只认头一次 —— 答复丢了再送，手机也不会收到两条。
//  · Bot 的回复交过去以后还盯着：Hub 那边可能排着（苹果一时不收、连不上），这中间在电脑上看过了、Bot 删了，就告诉 Hub
//    那几条不用发了。动手交之前先记下号（hub_local_handed），答复丢了也知道要撤哪条；撤这一句没送到就接着送。
//  · 先空着问一句要不要：Hub 没配密钥、名下没有手机开着通知，内容就不离开这台电脑。
//  · 老 Hub 没有这个地址（404）、绑定已经不算数：丢掉，不重试。没绑 Hub、关了「允许经 Hub 访问」：什么都不做。
//
// 订阅回调只起一个异步的活、绝不抛错：发布方（通知对账、结算）不等它，也不受它连累。
import { randomUUID } from "node:crypto";
import { asc, eq, inArray, lt, ne, or } from "drizzle-orm";
import type { ServerEvent } from "@navi/shared";
import { HUB_NOTICE_BATCH, HUB_NOTICE_TTL_MS, HUB_PUSH_TTL_MS, HUB_WITHDRAW_BATCH, type HubNotice } from "@navi/shared/hub-push";
import { isMultiUser } from "../auth/mode.js";
import { botReplyStands, isBotReply } from "../bot/notify.js";
import { bus } from "../bus.js";
import { db } from "../db/index.js";
import { hubLocalHanded, hubLocalNotices } from "../db/schema.js";
import { noticeStands } from "../system-notify.js";
import { OutboundWithheld } from "../hub/outbound-request.js";
import { HubCallError, notifyHub } from "./hub-client.js";
import { hubBinding, type HubLocalBinding } from "./state.js";

const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 30_000];
/** 最多攒这么多条，再多就丢最早的。 */
const MAX_ROWS = 200;
/** 启动后等一会儿再送上次剩下的：先让任务状态收拾完。 */
const START_DELAY_MS = 5_000;

type Notice = Extract<ServerEvent, { type: "task.notify" }>;
type Row = typeof hubLocalNotices.$inferSelect;

const clip = (text: string, max: number): string => {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
};

/** 哪一条绑定。换绑之后旧的不送到新 Hub。 */
const bindingKey = (binding: HubLocalBinding): string => `${binding.hubUrl} ${binding.bindingId ?? binding.boundAt}`;

/** 和拨隧道同一个条件（connector.ts）：绑着、允许经 Hub 访问、不是多人模式。 */
async function usableBinding(): Promise<HubLocalBinding | null> {
  const binding = await hubBinding();
  return binding?.enabled && !(await isMultiUser()) ? binding : null;
}

async function stage(event: Notice): Promise<boolean> {
  const at = new Date();
  const binding = await usableBinding();
  if (!binding) return false;
  const notice: HubNotice = {
    id: randomUUID(), at: at.toISOString(), taskId: event.taskId, projectId: event.projectId, kind: event.kind,
    title: clip(event.title, 120), subtitle: clip(event.subtitle, 60), body: clip(event.body, 500),
  };
  await db.insert(hubLocalNotices).values({
    id: notice.id, binding: bindingKey(binding), taskId: event.taskId, entry: event.key.slice(event.taskId.length + 1),
    notice: JSON.stringify(notice), at: at.getTime(),
  });
  return true;
}

/** 这件事此刻还该不该说。null = 这一下看不清。 */
const stands = async (row: Row): Promise<boolean | null> => (await botReplyStands(row.taskId, row.entry)) ?? noticeStands(row.taskId, row.entry);

const remove = async (rows: Row[]): Promise<void> => {
  if (rows.length) await db.delete(hubLocalNotices).where(inArray(hubLocalNotices.id, rows.map((row) => row.id)));
};

/** 交过的里面不用再发的那几条的号。 */
async function goneReplies(): Promise<string[]> {
  const gone: string[] = [];
  for (const row of await db.select().from(hubLocalHanded).orderBy(asc(hubLocalHanded.at))) {
    if (gone.length === HUB_WITHDRAW_BATCH) break;
    if ((await botReplyStands(row.taskId, row.entry)) === false) gone.push(row.id);
  }
  return gone;
}

/** 走一趟。drained = 没有要送、要撤的了；more = 还有，接着走；later = 这一下送不了，过一会儿再来。 */
async function pass(): Promise<"drained" | "more" | "later"> {
  const binding = await usableBinding();
  if (!(await db.select({ id: hubLocalNotices.id }).from(hubLocalNotices).limit(1)).length
    && !(await db.select({ id: hubLocalHanded.id }).from(hubLocalHanded).limit(1)).length) return "drained";
  if (!binding) {
    await db.delete(hubLocalNotices);
    await db.delete(hubLocalHanded);
    return "drained";
  }
  await db.delete(hubLocalHanded).where(or(ne(hubLocalHanded.binding, bindingKey(binding)), lt(hubLocalHanded.at, Date.now() - HUB_PUSH_TTL_MS)));
  await db.delete(hubLocalNotices).where(ne(hubLocalNotices.binding, bindingKey(binding)));
  await db.delete(hubLocalNotices).where(lt(hubLocalNotices.at, Date.now() - HUB_NOTICE_TTL_MS));
  const all = await db.select().from(hubLocalNotices).where(eq(hubLocalNotices.binding, bindingKey(binding))).orderBy(asc(hubLocalNotices.at));
  await remove(all.slice(0, -MAX_ROWS));
  const rows = all.slice(-MAX_ROWS);
  const gone = await goneReplies();
  if (!rows.length && !gone.length) return "drained";
  const bound = async () => {
    const now = await usableBinding();
    return !!now && bindingKey(now) === bindingKey(binding);
  };
  try {
    const asked = await notifyHub(binding.hubUrl, binding.bindingId, [], gone, bound);
    if (gone.length) await db.delete(hubLocalHanded).where(inArray(hubLocalHanded.id, gone));
    if (!asked.wanted) {
      await remove(rows);
      return "more";
    }
    const batch: Row[] = [];
    let unclear = false;
    for (const row of rows) {
      if (batch.length === HUB_NOTICE_BATCH) break;
      const standing = await stands(row);
      if (standing) batch.push(row);
      else if (standing === null) unclear = true;
      else await remove([row]);
    }
    if (!batch.length) return unclear ? "later" : "more";
    const replies = batch.filter((row) => isBotReply(row.entry)).map(({ id, binding, taskId, entry, at }) => ({ id, binding, taskId, entry, at }));
    if (replies.length) await db.insert(hubLocalHanded).values(replies).onConflictDoNothing();
    const { wanted } = await notifyHub(binding.hubUrl, binding.bindingId, batch.map((row) => JSON.parse(row.notice) as HubNotice), [], async () => {
      for (const row of batch) if (!(await stands(row))) return false;
      return bound();
    });
    await remove(wanted ? batch : rows);
    return "more";
  } catch (error) {
    // 从头再看一趟：处理掉的、绑定变了的在那里收掉，剩下的接着送。
    if (error instanceof OutboundWithheld) return "more";
    if (!(error instanceof HubCallError)) throw error;
    // 老 Hub 没有这个地址；这条绑定在 Hub 上不算数了。
    if (error.status === 404 || error.status === 405 || error.body?.notify === "unbound") {
      await remove(rows);
      await db.delete(hubLocalHanded);
      return "more";
    }
    // 连不上、Hub 正在重启时不出声：隧道那边已经在说了。
    if (error.status >= 400 && error.status < 500) complain(`Hub 不收：${error.message}`);
    return "later";
  }
}

const complained = new Set<string>();
/** 同一句一个进程里只说一次。 */
function complain(text: string): void {
  if (complained.has(text)) return;
  complained.add(text);
  console.warn(`[navi] 手机通知：${text}`);
}

let pumping = false;
let again = false;
let failures = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

function kick(): void {
  again = true;
  // 正等着重试：新来的跟着那一次一起送。
  if (pumping || timer) return;
  pumping = true;
  void (async () => {
    let outcome: Awaited<ReturnType<typeof pass>> = "drained";
    try {
      while (again) {
        again = false;
        outcome = await pass();
        if (outcome === "more") again = true;
        if (outcome !== "later") failures = 0;
        else break;
      }
    } catch (error) {
      complain(`没送出去（${(error as Error).message}）`);
      outcome = "later";
    } finally {
      pumping = false;
    }
    if (outcome === "later") retryLater();
  })();
}

function retryLater(): void {
  timer = setTimeout(() => {
    timer = null;
    kick();
  }, RETRY_DELAYS_MS[Math.min(failures++, RETRY_DELAYS_MS.length - 1)]);
  timer.unref();
}

let running = false;

/** 监听之后由 boot-work.ts 调一次（和隧道同一个条件：拿到单实例锁的那份进程，预览实例不起）。 */
export function startHubNotices(): void {
  if (running) return;
  running = true;
  bus.subscribe((event) => {
    // 看过了、Bot 删了：交过去的那几条可能要撤。Hub 随时会再发，不等下一次重试。
    if (event.type === "task.reads" || event.type === "bots.changed") {
      if (timer) clearTimeout(timer);
      timer = null;
      return kick();
    }
    if (event.type !== "task.notify") return;
    void stage(event).then((staged) => { if (staged) kick(); }).catch((error) => complain(`没记下（${(error as Error).message}）`));
  });
  setTimeout(kick, START_DELAY_MS).unref();
}
