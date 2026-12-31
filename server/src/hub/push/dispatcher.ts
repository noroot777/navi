// 把排着的通知发给苹果（docs/hub.md 17.5）。队列在库里，Hub 重启后接着发。
//
//  · 该不该发，每次发之前现看：密钥还在、那台机器还是那一条绑定、账号没停用、这部手机的登记还算数。解绑、停用、重置密钥、
//    换账号登记以后，排着的都到这里为止，不靠每条撤销路径记得清队列。
//  · 没发成的有限次重试，过期作废；不管哪种结局，这一行连同内容一起删。
//  · 一个账号同时只占两个位子，全 Hub 八个：谁的通知堵住了都挡不住别人的。
//  · 日志只写原因，同一个原因十分钟一句；标题、正文、令牌、密钥都不进日志。
import type { HubNotice, PushDeviceView, PushKeyView, PushTestResult } from "@navi/shared/hub-push";
import { randomUUID } from "node:crypto";
import { IS_PREVIEW_INSTANCE } from "../../preview-instance.js";
import { activeBindingOf, bindingsOfUser, type BindingRow } from "../bindings.js";
import { ApnsClient, explainOutcome, verdictOf, type ApnsOutcome } from "./apns.js";
import { readPushKey, type PushKey } from "./key.js";
import { noticePayload, testPayload } from "./payload.js";
import {
  clearKeyProblem, deleteDevice, dropExpiredJobs, finishJob, liveDevicesOf, nextDueAt, nextDueJob, noteKeyProblem, postponeJob, readKeyProblem,
  type DeviceRow, type JobRow,
} from "./store.js";

const MAX_INFLIGHT = 8;
const MAX_INFLIGHT_PER_USER = 2;
/** 第 N 次没发成之后等多久再试；用完就算了。 */
const RETRY_DELAYS_MS = [2_000, 10_000, 30_000, 2 * 60_000, 5 * 60_000];
const LOG_EVERY_MS = 10 * 60_000;
const TEST_TTL_MS = 5 * 60_000;

export class PushDispatcher {
  private readonly apns = new ApnsClient();
  private readonly inflight = new Map<string, string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pumping = false;
  private again = false;
  private readonly logged = new Map<string, number>();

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

  /** 这一条此刻还该不该发，该发就给齐要用的。 */
  private async standing(job: JobRow): Promise<{ key: PushKey; binding: BindingRow; device: DeviceRow } | null> {
    if (Date.now() >= job.expiresAt) return null;
    const key = readPushKey();
    const binding = await activeBindingOf(job.fingerprint);
    if (key.kind !== "ok" || !binding || binding.id !== job.bindingId || binding.userId !== job.userId) return null;
    const device = (await liveDevicesOf(job.userId)).find((row) => row.id === job.deviceId);
    return device ? { key: key.key, binding, device } : null;
  }

  private async deliver(job: JobRow): Promise<void> {
    const ready = await this.standing(job);
    if (!ready) return finishJob(job.id);
    const { key, binding, device } = ready;
    const notice = JSON.parse(job.notice) as HubNotice;
    const outcome = await this.apns.send(key, {
      environment: device.environment, token: device.token, id: job.id, collapseId: job.noticeId, expiresAt: job.expiresAt,
      payload: noticePayload(notice, binding, await bindingsOfUser(job.userId)),
    }, async () => {
      const now = await this.standing(job);
      return !!now && now.key.updatedAt === key.updatedAt && now.device.token === device.token && now.device.environment === device.environment;
    });
    // 等连接的那几秒里换了密钥、系统换了令牌：照新的再来一次；别的都是不该发了，下一次取到时由 standing 收掉。
    if (outcome.kind === "withheld") return postponeJob(job.id, job.attempts, Date.now());
    const verdict = await this.settle(key, device, outcome);
    const delay = RETRY_DELAYS_MS[job.attempts];
    if (verdict === "retry" && delay !== undefined && Date.now() + delay < job.expiresAt) return postponeJob(job.id, job.attempts + 1, Date.now() + delay);
    await finishJob(job.id);
  }

  /** 苹果的答复落到登记和密钥的状态上。 */
  private async settle(key: PushKey, device: DeviceRow, outcome: ApnsOutcome): Promise<ReturnType<typeof verdictOf>> {
    const verdict = verdictOf(outcome);
    if (outcome.kind === "sent") await clearKeyProblem(key.updatedAt, device.environment);
    else {
      this.log(outcome.kind === "refused" ? `苹果没有收（${outcome.status} ${outcome.reason}）` : outcome.kind === "unreachable" ? `连不上苹果的推送服务器（${outcome.detail}）` : null);
      if (verdict === "device_gone") {
        // 苹果确认失效之后手机又来登记过：那一次算数，这份登记留着。
        const since = outcome.kind === "refused" ? outcome.timestamp : null;
        if (since === null || Date.parse(device.registeredAt) <= since) await deleteDevice(device);
      }
      if (verdict === "key_rejected" && outcome.kind === "refused") {
        await noteKeyProblem({ keyVersion: key.updatedAt, environment: device.environment, reason: outcome.reason, text: explainOutcome(outcome) });
      }
    }
    return verdict;
  }

  /** 给自己的一部手机发一条测试，当场等结果，不排队、不重试。null = 没有这部手机。 */
  async test(userId: string, deviceId: PushDeviceView["id"]): Promise<PushTestResult | null> {
    const find = async () => (await liveDevicesOf(userId)).find((row) => row.id === deviceId) ?? null;
    const device = await find();
    if (!device) return null;
    if (IS_PREVIEW_INSTANCE) return { ok: false, error: "预览实例不发推送", removed: false };
    const read = readPushKey();
    if (read.kind !== "ok") return { ok: false, error: read.kind === "missing" ? "这台 Hub 还没配推送密钥" : read.error, removed: false };
    const id = randomUUID();
    const outcome = await this.apns.send(read.key, {
      environment: device.environment, token: device.token, id, collapseId: id, expiresAt: Date.now() + TEST_TTL_MS, payload: testPayload(),
    }, async () => {
      const [now, key] = [await find(), readPushKey()];
      return now?.token === device.token && key.kind === "ok" && key.key.updatedAt === read.key.updatedAt;
    });
    await this.settle(read.key, device, outcome);
    if (outcome.kind === "sent") return { ok: true };
    return { ok: false, error: explainOutcome(outcome), removed: !(await find()) };
  }

  private log(reason: string | null): void {
    if (!reason) return;
    const now = Date.now();
    for (const [text, at] of this.logged) if (now - at > LOG_EVERY_MS) this.logged.delete(text);
    if (this.logged.has(reason)) return;
    this.logged.set(reason, now);
    console.warn(`[navi] Hub 推送：${reason}`);
  }
}

export async function pushKeyView(): Promise<PushKeyView> {
  const read = readPushKey();
  if (read.kind === "missing") return { configured: false, keyId: null, teamId: null, updatedAt: null, problem: null };
  if (read.kind === "broken") return { configured: true, keyId: null, teamId: null, updatedAt: null, problem: read.error };
  const { keyId, teamId, updatedAt } = read.key;
  return { configured: true, keyId, teamId, updatedAt, problem: (await readKeyProblem(updatedAt))?.text ?? null };
}
