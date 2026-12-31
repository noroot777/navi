// 把排着的通知发出去，直接给苹果或者经推送中转（route.ts；docs/hub.md 17.5）。队列在库里，Hub 重启后接着发。
//
//  · 该不该发，轮到它上连接的那一刻现看（store.ts `jobStands`、两条路各自的 `gate`）：这条路还通、那台机器还是那一条绑定、账号
//    没停用、还是排上时的那份登记。解绑、停用、重置密钥、换账号登记以后，排着的都到这里为止，不靠每条撤销路径记得清队列。
//  · 没发成的有限次重试，过期作废；不管哪种结局，这一行连同内容一起删。
//  · 一个账号同时只占两个位子，全 Hub 八个：谁的通知堵住了都挡不住别人的。
//  · 日志只写原因，同一个原因十分钟一句；标题、正文、令牌、凭证、密钥都不进日志。
import { PUSH_TOPIC, type HubNotice, type PushDeviceView, type PushTestResult } from "@navi/shared/hub-push";
import { randomUUID } from "node:crypto";
import { IS_PREVIEW_INSTANCE } from "../../preview-instance.js";
import { bindingsOfUser } from "../bindings.js";
import { explainOutcome, verdictOf, type ApnsClient, type ApnsOutcome } from "./apns.js";
import type { PushKey } from "./key.js";
import { noteKeyOutcome } from "./key-health.js";
import { apnsPayload, noticeContent, sealFor, testContent } from "./payload.js";
import { quietLog } from "./rate-window.js";
import { callRelay, explainRelay, relayVerdict } from "./relay-client.js";
import { currentRoute, exitOf, noteRelay, sameExit, type Exit } from "./route.js";
import { deleteDevice, dropExpiredJobs, finishJob, jobStands, liveDevice, nextDueAt, nextDueJob, postponeJob, type DeviceRow, type JobRow } from "./store.js";

const MAX_INFLIGHT = 8;
const MAX_INFLIGHT_PER_USER = 2;
/** 第 N 次没发成之后等多久再试；用完就算了。 */
const RETRY_DELAYS_MS = [2_000, 10_000, 30_000, 2 * 60_000, 5 * 60_000];
const TEST_TTL_MS = 5 * 60_000;

type Message = { id: string; collapseId: string; expiresAt: number; content: string };
type Result = { verdict: ReturnType<typeof verdictOf> | "withheld"; error: string; retryAfterMs: number };

export class PushDispatcher {
  private readonly inflight = new Map<string, string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pumping = false;
  private again = false;
  private readonly log = quietLog("Hub 推送");

  constructor(private readonly apns: ApnsClient) {}

  /** 有新排上的、有一条发完了、到了重试的时刻：看看还能发哪些。 */
  kick(): void {
    if (IS_PREVIEW_INSTANCE) return;
    this.again = true;
    if (this.pumping) return;
    this.pumping = true;
    void (async () => {
      try {
        while (this.again) {
          this.again = false;
          await this.pump();
        }
      } catch (error) {
        this.log(`读不了待发队列（${(error as Error).message}）`);
        this.wakeAt(Date.now() + 30_000);
      } finally {
        this.pumping = false;
      }
    })();
  }

  private async pump(): Promise<void> {
    await dropExpiredJobs();
    while (this.inflight.size < MAX_INFLIGHT) {
      const counts = new Map<string, number>();
      for (const userId of this.inflight.values()) counts.set(userId, (counts.get(userId) ?? 0) + 1);
      const busy = [...counts].filter(([, count]) => count >= MAX_INFLIGHT_PER_USER).map(([userId]) => userId);
      const job = await nextDueJob([...this.inflight.keys()], busy);
      if (!job) break;
      this.inflight.set(job.id, job.userId);
      void this.deliver(job)
        .catch(async (error) => {
          // 库读写出错：别立刻又取到同一条。
          this.log(`发一条通知时出错（${(error as Error).message}）`);
          await postponeJob(job.id, job.attempts, Date.now() + 30_000).catch(() => {});
        })
        .finally(() => {
          this.inflight.delete(job.id);
          this.kick();
        });
    }
    const next = await nextDueAt([...this.inflight.keys()]);
    // 已经到点、只是没位子的，等在发的那几条完了自会接着取。
    if (next !== null && (next > Date.now() || !this.inflight.size)) this.wakeAt(Math.max(next, Date.now() + 50));
  }

  private wakeAt(at: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.kick();
    }, Math.min(at - Date.now(), 10 * 60_000));
    this.timer.unref();
  }

  /** 从这条路发给这份登记，真要发的那一刻再核一遍：`current` 说这份登记此刻还算数，它和这条路都没换过。 */
  private async send(exit: Exit, device: DeviceRow, message: Message, current: () => Promise<DeviceRow | null>): Promise<Result> {
    const { content, ...rest } = message;
    const sealed = sealFor(device.sealKey, content);
    const gate = async () => {
      const now = await current();
      return now?.token === device.token && now.environment === device.environment && now.sealKey === device.sealKey && sameExit(exit, await exitOf(now));
    };
    if (exit.kind === "own") {
      const topic = device.topic ?? PUSH_TOPIC;
      const outcome = await this.apns.send(exit.key, { ...rest, environment: device.environment, token: device.token, topic, payload: apnsPayload(sealed) }, gate);
      await this.settle(exit.key, device, topic, outcome);
      if (outcome.kind === "sent") return { verdict: "sent", error: "", retryAfterMs: 0 };
      return { verdict: outcome.kind === "withheld" ? "withheld" : verdictOf(outcome), error: explainOutcome(outcome), retryAfterMs: 0 };
    }
    // 经中转登记的都给了公钥（routes.ts），这里只是不让没封的内容有机会出去。
    if (sealed === null) return { verdict: "drop", error: "这部手机没有给公钥：在手机上打开一次 Navi", retryAfterMs: 0 };
    const outcome = await callRelay(exit.url, { op: "send", grant: device.token, ...rest, sealed }, { gate });
    await noteRelay(exit.url, outcome);
    if (outcome.kind === "ok") return { verdict: "sent", error: "", retryAfterMs: 0 };
    const [verdict, error] = [relayVerdict(outcome), explainRelay(outcome)];
    if (verdict === "device_gone") await deleteDevice(device);
    else if (verdict !== "withheld") this.log(error);
    return { verdict, error, retryAfterMs: outcome.kind === "refused" ? outcome.retryAfterMs : 0 };
  }

  private async deliver(job: JobRow): Promise<void> {
    const standing = await jobStands(job.id);
    const exit = standing && await exitOf(standing.device);
    if (!standing || !exit) return finishJob(job.id);
    const { binding, device } = standing;
    const { verdict, retryAfterMs } = await this.send(exit, device, {
      id: job.id, collapseId: job.noticeId, expiresAt: job.expiresAt,
      content: noticeContent(JSON.parse(job.notice) as HubNotice, binding, await bindingsOfUser(job.userId)),
    }, async () => (await jobStands(job.id))?.device ?? null);
    // 等的那几秒里换了路、手机换了令牌：照新的再来一次；别的都是不该发了，下一次取到时由 jobStands 收掉。
    if (verdict === "withheld") return postponeJob(job.id, job.attempts, Date.now());
    const wait = RETRY_DELAYS_MS[job.attempts];
    const dueAt = Date.now() + Math.max(wait ?? 0, retryAfterMs);
    if (verdict === "retry" && wait !== undefined && dueAt < job.expiresAt) return postponeJob(job.id, job.attempts + 1, dueAt);
    await finishJob(job.id);
  }

  /** 苹果的答复落到登记和密钥的状态上。 */
  private async settle(key: PushKey, device: DeviceRow, topic: string, outcome: ApnsOutcome): Promise<void> {
    await noteKeyOutcome(key, { environment: device.environment, topic }, outcome);
    if (outcome.kind === "unreachable") this.log(`连不上苹果的推送服务器（${outcome.detail}）`);
    if (outcome.kind !== "refused") return;
    this.log(`苹果没有收（${outcome.status} ${outcome.reason}）`);
    // 苹果确认失效之后手机又来登记过：那一次算数，这份登记留着。
    if (verdictOf(outcome) === "device_gone" && (outcome.timestamp === null || Date.parse(device.registeredAt) <= outcome.timestamp)) await deleteDevice(device);
  }

  /** 给自己的一部手机发一条测试，当场等结果，不排队、不重试。null = 没有这部手机。 */
  async test(userId: string, deviceId: PushDeviceView["id"]): Promise<PushTestResult | null> {
    const find = () => liveDevice(userId, deviceId);
    const device = await find();
    if (!device) return null;
    if (IS_PREVIEW_INSTANCE) return { ok: false, error: "预览实例不发推送", removed: false };
    const exit = await exitOf(device);
    if (!exit) return { ok: false, error: await this.whyNoExit(device), removed: false };
    const id = randomUUID();
    const { verdict, error } = await this.send(exit, device, { id, collapseId: id, expiresAt: Date.now() + TEST_TTL_MS, content: testContent() }, find);
    return verdict === "sent" ? { ok: true } : { ok: false, error, removed: !(await find()) };
  }

  private async whyNoExit(device: DeviceRow): Promise<string> {
    const route = await currentRoute();
    if (route.kind === "broken") return route.error;
    if (route.kind !== "none") return "这部手机还是按以前的方式登记的：在手机上打开一次 Navi";
    return device.relay ? "推送中转关掉了" : "这台 Hub 还没配推送密钥";
  }
}
