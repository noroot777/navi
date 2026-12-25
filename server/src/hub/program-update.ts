// Hub 在网页上更新自己（docs/hub.md 10.6）：管理员在 `/hub` 点一下，下载官方包、验签、换过去、重启。
//
//  · `GET /api/hub/program`：正在跑哪一版、最新是哪一版、更新到哪一步、上次为什么没成。`?check=0`：不去问最新是哪一版，
//    页面盯着更新进度时用，不让外网快慢耽误它知道换好了没有。
//  · `POST /api/hub/program/update {version}`：开始更新。应答时只是开工，进度看上面那个。
//
// 不需要 root，也不碰 `/opt`：新版本放在自己的数据目录里，自己退出，由 systemd 拉起来时启动脚本转去起它。备份库、
// 起不来时退回去，都要等这个进程退出之后才能做，在 program-launch.ts。
import type { Hono } from "hono";
import { isOfficialVersion, type HubProgramView } from "@navi/shared/hub";
import { actorOf } from "../auth/context.js";
import { currentWebBuild } from "../web-build.js";
import { PROGRAM_BASE, ProgramFiles, type ProgramFailure } from "./program-files.js";
import { ProgramError, downloadPackage, latestVersion, unpackProgram } from "./program-package.js";
import { releasePublicKey } from "./release-key.js";
import { requireAdmin } from "./web-routes.js";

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
  /** 盘上那份的底：写不进盘时页面照样看得到原因。 */
  private failure: ProgramFailure | null = this.files.failure();

  constructor(private readonly base: () => Promise<string>) {}

  /**
   * 服务全起好了、马上要放请求进来时调一次：这一版站住了，从此不再退回。必须在放请求之前：放进来之后存下的东西，退回时
   * 会跟着库一起没了。站不住（抛错）就不能开门。
   */
  settle(): void {
    if (!PROGRAM_BASE) return;
    this.files.confirm();
    // 下面这些没收成不影响服务，下次启动再收。
    const attempt = (what: string, run: () => void) => {
      try { run(); } catch (error) { console.error(`[navi] Hub：${what}：${(error as Error).message}`); }
    };
    attempt("读不出上次更新的结果", () => {
      const back = this.files.rolledBack();
      if (back) this.fail(back.version, back.why);
      this.files.clearRolledBack();
    });
    const { failure, version } = this;
    if (failure && version && isOfficialVersion(version) && !newer(failure.version, version)) {
      this.failure = null;
      attempt("删不掉上次没更新成的记录", () => this.files.setFailure(null));
    }
    attempt("没能清掉旧版本", () => this.files.tidy(PROGRAM_BASE));
  }

  async view({ check = true } = {}): Promise<HubProgramView> {
    const checkError = this.blocked || this.update || !check ? null : await this.check();
    const latest = this.latest?.version ?? null;
    return {
      version: this.version, latest, checkError, blocked: this.blocked,
      canUpdate: !this.blocked && !!latest && newer(latest, this.version!),
      update: this.update, failure: this.update ? null : this.failure,
    };
  }

  /** 开始更新；不能开始就回为什么。 */
  start(version: string, by: string): string | null {
    if (this.blocked) return this.blocked;
    if (this.update) return `正在更新到 ${this.update.version}`;
    if (version !== this.latest?.version || !newer(version, this.version!)) return "最新版本变了，刷新页面再更新";
    this.update = { version, phase: "downloading", received: 0, total: 0 };
    console.log(`[navi] Hub：${by} 在网页上更新到 ${version}（现在是 ${this.version}）`);
    void this.run(version).catch((error) => {
      this.update = null;
      this.fail(version, error instanceof ProgramError ? error.message : `更新中断：${(error as Error).message}`);
      try { this.files.clearStaging(); } catch { /* 下次更新、下次启动都会再清 */ }
    });
    return null;
  }

  private async run(version: string): Promise<void> {
    // 先记成没更新成：下载、安装到一半 Hub 被重启了，起来后还说得出上次怎么了。换成新版本就作废（settle）。
    this.files.setFailure({ version, error: `更新到 ${version} 时 Hub 中途重启了，没有换过去`, at: new Date().toISOString() });
    this.files.freshStaging();
    const file = await downloadPackage({
      base: await this.base(), version, dir: this.files.staging, publicKey: releasePublicKey(),
      onProgress: (received, total) => { this.update = { version, phase: "downloading", received, total }; },
    });
    const { received, total } = this.update!;
    this.update = { version, phase: "installing", received, total };
    this.files.install(await unpackProgram(file, version, this.files.staging), version);
    this.files.switchTo(version, PROGRAM_BASE);
    this.update = { version, phase: "restarting", received, total };
    console.log(`[navi] Hub：${version} 装好了，重启换过去`);
    setTimeout(() => process.kill(process.pid, "SIGTERM"), EXIT_AFTER_MS);
  }

  private fail(version: string, error: string): void {
    console.error(`[navi] Hub：没能更新到 ${version}：${error}`);
    this.failure = { version, error, at: new Date().toISOString() };
    try {
      this.files.setFailure(this.failure);
    } catch (reason) {
      console.error(`[navi] Hub：这次的原因没能存下来，重启后就看不到了：${(reason as Error).message}`);
    }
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
  api.get("/hub/program", async (c) => requireAdmin(c) ?? c.json(await updater.view({ check: c.req.query("check") !== "0" })));

  api.post("/hub/program/update", async (c) => {
    const refused = requireAdmin(c);
    if (refused) return refused;
    const body = await c.req.json<{ version?: unknown } | null>().catch(() => null);
    if (typeof body?.version !== "string") return c.json({ error: "要给 version（更新到哪一版）" }, 400);
    const problem = updater.start(body.version, actorOf(c).name);
    return problem ? c.json({ error: problem }, 409) : c.json(await updater.view(), 202);
  });
}
