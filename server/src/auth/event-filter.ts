// SSE 事件的可见性过滤(§十二 —— 计划把这一条点名成验收基准)。
//
// 全局事件流是最容易漏的那个面:它不是「一条查询加个 where」,而是一条已经建立好的
// 长连接,后端广播什么它就推什么。不过滤的话,共享同一台 navi 的两个人里,任何一个人
// 的任务标题、提问原文、agent 正文都会实时推给另一个人 —— 界面上看不到那个任务,
// 但 DevTools 的 Network 面板里一条不落。
//
// 判据只有一条:**事件所属任务的项目,这个人看不看得见**。与列表页共用
// visibility.ts 的同一份 visibleProjectIds,不另写一套;Bot 私有那一半也用 visibility.ts 的判据。
//
// 两处缓存,都是为了让「每条事件一次 DB 查询」不成立:
//  ① taskId → projectId:任务不会换项目,所以这条缓存只增不改。
//  ② actor → 可见项目集合:按秒失效。改成员后最多 3 秒才生效 —— 权限收紧的即时性
//     换掉的是每条事件一次 join,这个取舍在「相互信任的小团队」这个定位下是划算的。
import { eq } from "drizzle-orm";
import type { ServerEvent } from "@navi/shared";
import { db } from "../db/index.js";
import { tasks } from "../db/schema.js";
import { ownerIdOf, type Actor } from "./context.js";
import { isMultiUser } from "./mode.js";
import { botProjectClosedTo, botTaskClosedTo, visibleProjectIds } from "./visibility.js";
import { botProjectIds } from "../bot/registry.js";

const projectOfTask = new Map<string, string>();

/** 任务建出来时顺手填缓存 —— 那条事件本身就带着 projectId。 */
export function rememberTaskProject(taskId: string, projectId: string): void {
  projectOfTask.set(taskId, projectId);
}

export function forgetTask(taskId: string): void {
  projectOfTask.delete(taskId);
}

async function projectIdOf(taskId: string): Promise<string | null> {
  const hit = projectOfTask.get(taskId);
  if (hit) return hit;
  const row = (await db.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, taskId))).at(0);
  if (!row) return null;
  projectOfTask.set(taskId, row.projectId);
  return row.projectId;
}

/** 事件挂在哪个任务上。除 project.updated、task.reads、projects.reordered、bots.changed 外,所有 ServerEvent 变体要么带 taskId,要么带整个 task。 */
function taskIdOf(ev: ServerEvent): string | null {
  if ("taskId" in ev && typeof ev.taskId === "string") return ev.taskId;
  if ("task" in ev && ev.task) {
    rememberTaskProject(ev.task.id, ev.task.projectId);
    return ev.task.id;
  }
  return null;
}

const VISIBLE_TTL_MS = 3_000;

/**
 * 给一条 SSE 连接造一个过滤器。返回的函数是**同步**的 —— 它必须能在 bus 的回调里
 * 直接判断:回调是同步的,await 一下事件就得先排队,顺序会乱。所以可见集合走后台
 * 定时刷新,判断本身只读内存。
 */
export function makeEventFilter(actor: Actor): {
  allow: (ev: ServerEvent) => boolean;
  refresh: () => Promise<void>;
  stop: () => void;
} {
  let visible: Set<string> | null = null; // null = 不设限
  let unrestricted = true;
  let multiUser = false;
  let stopped = false;

  const refresh = async () => {
    if (stopped) return;
    multiUser = await isMultiUser();
    // 自用模式也要问一句：Bot 的回合凭证在自用模式下照样只看得见它勾的项目（visibility.ts）。
    // botProjectIds 这一问顺带让 Bot 名单的同步快照就绪（下面 allow 里同步判 Bot 私有要用）。
    [visible] = await Promise.all([visibleProjectIds(actor), botProjectIds()]);
    unrestricted = visible === null;
  };

  /** 事件挂在别人的 Bot 对话（或它的隐藏项目）上。按 Bot 名单的同步快照判，不走归属缓存：缓存没命中时放过去就是泄漏。 */
  const closedBot = (ev: ServerEvent): boolean => {
    if ((ev.type === "project.updated" || ev.type === "retro.updated" || ev.type === "task.notify") && botProjectClosedTo(actor, ev.projectId, multiUser)) return true;
    const taskId = taskIdOf(ev);
    return !!taskId && botTaskClosedTo(actor, taskId, multiUser);
  };

  const timer = setInterval(() => void refresh().catch(() => {}), VISIBLE_TTL_MS);
  // Node 的定时器会拖住进程退出;这条只是缓存刷新,不该有这个副作用。
  timer.unref?.();

  return {
    allow(ev) {
      // 挂在人身上的事件：只推给他本人。排在 unrestricted 之前 —— 实例管理员看得见所有项目，
      // 却不该被别人的已读记录叫去重拉一遍自己那份。
      if (ev.type === "task.reads" || ev.type === "projects.reordered" || ev.type === "bots.changed") return ev.ownerUserId === ownerIdOf(actor);
      // 系统通知只弹给任务主人（多人模式），主人也得看得见这个任务（下面按任务照常核）。别人的任务看得见也不弹。
      if (ev.type === "task.notify" && multiUser && ev.ownerUserId !== ownerIdOf(actor)) return false;
      // 设备申请：放谁进来归机主本人（remote-access-routes.ts ownerRefusal 同一个判据），回合凭证不收。多人模式没有配对。
      if (ev.type === "pair.requests") return !multiUser && actor.kind === "single";
      // Bot 私有（§8）排在 unrestricted 之前：「不设限」说的是普通项目，别人 Bot 的对话实例管理员也收不到。
      if (closedBot(ev)) return false;
      if (unrestricted) return true;
      // 挂在项目上、不挂在任务上的事件：直接按项目可见性判。
      if (ev.type === "project.updated" || ev.type === "retro.updated") return !!visible?.has(ev.projectId);
      // 整理进度：只是几个计数，不带任何项目的信息。
      if (ev.type === "retro.status") return true;
      // 「开着的任务都重取一下动作」：不带任何任务的信息，谁都可以收。
      if (ev.type === "task.actions.stale.all") return true;
      // 「服务正在准备重启」：说的是整份服务，不带任何任务。
      if (ev.type === "service.freeze") return true;
      // 系统通知自带项目（服务端判的），直接按它核，不走下面的归属缓存：缓存没命中时那一条会被丢掉，别的事件下一条
      // 就补上了，通知却是一次性的 —— 服务端已经记了账，不会再推（重启后收拾出来的中断就是这样丢的）。
      if (ev.type === "task.notify") return !!visible?.has(ev.projectId);
      const taskId = taskIdOf(ev);
      // 认不出归属的事件一律**不推**。宁可漏一条无害的广播,也好过默认放行 ——
      // 将来新增一种事件时,忘了在这里登记的后果是「少显示了点东西」而不是越权。
      if (!taskId) return false;
      const projectId = projectOfTask.get(taskId);
      if (!projectId) {
        // 缓存没命中就先放过、同时后台补齐。这一条事件的代价是可能漏推给正确的人
        // (下一条同任务的事件就对了),而不是错推给错误的人 —— 所以这里返回 false。
        void projectIdOf(taskId).catch(() => {});
        return false;
      }
      return !!visible?.has(projectId);
    },
    refresh,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
