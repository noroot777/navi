// Hub 在网页上更新自己（docs/hub.md 10.6）：管理员在 `/hub` 点一下，下载官方包、验签、换过去、重启。
//
//  · `GET /api/hub/program`：正在跑哪一版、最新是哪一版、更新到哪一步、上次为什么没成。
//  · `POST /api/hub/program/update {version}`：开始更新。应答时只是开工，进度看上面那个。
//
// 不需要 root，也不碰 `/opt`：新版本放在自己的数据目录里，自己退出，由 systemd 拉起来时启动脚本转去起它，起不来由
// 启动脚本退回去（desktop/linux/bin/navi，文件约定见 program-files.ts）。所以换过去之后这个进程管不了的事都在那边。
import { chmodSync } from "node:fs";
import { join } from "node:path";
import type { Hono } from "hono";
import { isOfficialVersion, type HubProgramView } from "@navi/shared/hub";
import { actorOf } from "../auth/context.js";
import { dbClient } from "../db/index.js";
import { resolveNaviDbFile } from "../db/path.js";
import { currentWebBuild } from "../web-build.js";
import { PROGRAM_BASE, ProgramFiles } from "./program-files.js";
import { ProgramError, downloadPackage, latestVersion, unpackProgram } from "./program-package.js";
import { releasePublicKey } from "./release-key.js";
import { requireAdmin } from "./web-routes.js";

const HEALTH_EVERY_MS = 200;
const LATEST_FRESH_MS = 10 * 60_000;
/** 换好之后等这么久再退出：让开着的页面问到一次「正在重启」。 */
const EXIT_AFTER_MS = 2_000;

/** 两个 x.y.z 比大小。 */
function newer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((version) => version.split(".").map(Number));
  const at = x!.findIndex((part, i) => part !== y![i]);
  return at >= 0 && x![at]! > y![at]!;
}

/** 这台为什么不能在网页上更新；能就是 null。 */
function blockedReason(version: string | null): string | null {
  if (!PROGRAM_BASE) return "这台不是用 Linux 服务器版安装的，要在服务器上更新";
  if (!version || !isOfficialVersion(version)) return "这台跑的是自己构建的版本，要在服务器上更新";
  // systemd 给它拉起的每个服务都带着这个；没有它，退出之后没人再拉起来。
  if (!process.env.INVOCATION_ID) return "这台不是由 systemd 启动的，要在服务器上更新";
  return null;
}

export class ProgramUpdater {
  private readonly files = new ProgramFiles();
  private readonly version = currentWebBuild()?.version ?? null;
  private readonly blocked = blockedReason(this.version);
  private latest: { version: string; at: number } | null = null;
  private lookup: Promise<string | null> | null = null;
  private update: HubProgramView["update"] = null;
  /** 上次更新留下的收好了没有。没收好之前不开始下一次：收拾时会清掉下一次正在用的文件。 */
  private settled = false;

  constructor(private readonly base: () => Promise<string>) {}

  /** 启动时调一次。接口真的答得了了（启动闸放开）才算起好；一直答不了，启动脚本到点会退回去。 */
  settleWhenHealthy(healthy: () => Promise<boolean>): void {
    if (!PROGRAM_BASE) return;
    const timer = setInterval(() => void healthy().then((ok) => {
      if (!ok || this.settled) return;
      clearInterval(timer);
      this.settled = true;
      this.settle();
    }, () => {}), HEALTH_EVERY_MS);
    timer.unref();
  }

  /** 服务起好了：这一版站住了；要是启动脚本退回来的，把哪一版没起来记下。 */
  private settle(): void {
    try {
      const rolledBack = this.files.takeRolledBack();
      this.files.confirm(PROGRAM_BASE);
      if (rolledBack) this.fail(rolledBack, `${rolledBack} 没能起来，已经退回 ${this.version}，数据也换回了更新前的`);
      const failure = this.files.failure();
      if (failure && this.version && isOfficialVersion(this.version) && !newer(failure.version, this.version)) this.files.setFailure(null);
    } catch (error) {
      console.error(`[navi] Hub：没能收好上次更新留下的文件：${(error as Error).message}`);
    }
  }

  async view(): Promise<HubProgramView> {
    const checkError = this.blocked || this.update ? null : await this.check();
    const latest = this.latest?.version ?? null;
    return {
      version: this.version, latest, checkError, blocked: this.blocked,
      canUpdate: !this.blocked && !!latest && newer(latest, this.version!),
      update: this.update, failure: this.files.failure(),
    };
  }

  /** 开始更新；不能开始就回为什么。 */
  start(version: string, by: string): string | null {
    if (this.blocked) return this.blocked;
    if (!this.settled) return "Hub 刚起来，过几秒再点";
    if (this.update) return `正在更新到 ${this.update.version}`;
    if (version !== this.latest?.version || !newer(version, this.version!)) return "最新版本变了，刷新页面再更新";
    this.update = { version, phase: "downloading", received: 0, total: 0 };
    this.files.setFailure(null);
    console.log(`[navi] Hub：${by} 在网页上更新到 ${version}（现在是 ${this.version}）`);
    void this.run(version).catch((error) => {
      this.update = null;
      this.files.clearStaging();
      this.fail(version, error instanceof ProgramError ? error.message : `更新中断：${(error as Error).message}`);
    });
    return null;
  }

  private async run(version: string): Promise<void> {
    this.files.freshStaging();
    const file = await downloadPackage({
      base: await this.base(), version, dir: this.files.staging, publicKey: releasePublicKey(),
      onProgress: (received, total) => { this.update = { version, phase: "downloading", received, total }; },
    });
    const { received, total } = this.update!;
    this.update = { version, phase: "installing", received, total };
    this.files.install(await unpackProgram(file, version, this.files.staging), version);
    const copy = join(this.files.staging, "db");
    await dbClient.execute({ sql: "VACUUM INTO ?", args: [copy] });
    chmodSync(copy, 0o600);
    this.files.switchTo(version, PROGRAM_BASE, { path: resolveNaviDbFile(), copy });
    this.update = { version, phase: "restarting", received, total };
    console.log(`[navi] Hub：${version} 装好了，重启换过去`);
    setTimeout(() => process.kill(process.pid, "SIGTERM"), EXIT_AFTER_MS);
  }

  private fail(version: string, error: string): void {
    console.error(`[navi] Hub：没能更新到 ${version}：${error}`);
    this.files.setFailure({ version, error, at: new Date().toISOString() });
  }

  /** 看最新是哪一版，回查不到的原因。查到的管 10 分钟；查不到的不记，再问就再查。 */
  private check(): Promise<string | null> {
    if (this.latest && Date.now() - this.latest.at < LATEST_FRESH_MS) return Promise.resolve(null);
    this.lookup ??= (async () => {
      try {
        this.latest = { version: await latestVersion(await this.base()), at: Date.now() };
        return null;
      } catch (error) {
        return (error as Error).message;
      } finally {
        this.lookup = null;
      }
    })();
    return this.lookup;
  }
}

export function mountHubProgramRoutes(api: Hono, updater: ProgramUpdater): void {
  api.get("/hub/program", async (c) => requireAdmin(c) ?? c.json(await updater.view()));

  api.post("/hub/program/update", async (c) => {
    const refused = requireAdmin(c);
    if (refused) return refused;
    const body = await c.req.json<{ version?: unknown } | null>().catch(() => null);
    if (typeof body?.version !== "string") return c.json({ error: "要给 version（更新到哪一版）" }, 400);
    const problem = updater.start(body.version, actorOf(c).name);
    return problem ? c.json({ error: problem }, 409) : c.json(await updater.view(), 202);
  });
}
