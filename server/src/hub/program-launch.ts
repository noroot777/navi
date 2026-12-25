// 网页更新换过去之后、新版本站住之前，每次起服务先走的那一步（docs/hub.md 10.6）：`navi program-trial <pid>`。
//
// 启动脚本 desktop/linux/bin/navi 见到 trial 就用 /opt 里那一版跑它，跑完才 exec 要起的那一版。备份库、数试过几次、退回去
// 都在这里，因为只有这一刻库上没有人：旧服务已经退出（它答应过的写入全在库里了），新版本还没开门。全程握着离线维护那把锁
// （maintenance-lock.ts），服务启动抢的是同一把。
//
// 锁到 exec 之前就得放，新版本自己还要拿。放锁到它在库上登记之间，靠 trial 里记的 pid 顶着：启动脚本 exec 之后 pid 不变，
// 那个进程活着，就是上一次启动还没有结果，别的启动一律不许往下走。
import { chmodSync, copyFileSync, renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolveNaviDbFile } from "../db/path.js";
import { MaintenanceLockError, NaviOnlineError, acquireMaintenanceLocks } from "../maintenance-lock.js";
import { registerNaviPresence } from "../navi-presence.js";
import { RUNS_DIR } from "../paths.js";
import { isPidAlive } from "../platform.js";
import { inspectProcess } from "../proc.js";
import { ResourceClaimError, resourceKeysFor, withResourceClaim } from "../resource-claim.js";
import { PROGRAM_BASE, ProgramFiles, type Trial } from "./program-files.js";

/** 起不来的试几次就退回。 */
const MAX_TRIES = 2;
/** 库上还有人时等这么久：旧服务在收尾、一条管理命令还没跑完。等不到就不起，由 systemd 再来。 */
const WAIT_MS = 20_000;
const START_TIME_TOLERANCE_MS = 10_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function stillStarting({ pid, startedAtMs }: Trial, self: number): boolean {
  if (!pid || pid === self || !isPidAlive(pid)) return false;
  const now = inspectProcess(pid)?.startedAtMs ?? null;
  return now === null || startedAtMs === null || Math.abs(now - startedAtMs) <= START_TIME_TOLERANCE_MS;
}

/** 库的完整一份，连同还没并进去的 -wal。写好才改成正式的名字。 */
function backUp(db: string, copy: string): void {
  const part = `${copy}.part`;
  rmSync(part, { force: true });
  const source = new DatabaseSync(db);
  try {
    source.prepare("VACUUM INTO ?").run(part);
    chmodSync(part, 0o600);
    renameSync(part, copy);
  } catch (error) {
    // 多半是盘满了：半份留着，连「退回去」那几个小文件都写不下。
    rmSync(part, { force: true });
    throw error;
  } finally {
    source.close();
  }
}

function restore(db: string, copy: string): void {
  const next = `${db}.restoring`;
  copyFileSync(copy, next);
  for (const suffix of ["-wal", "-shm"]) rmSync(`${db}${suffix}`, { force: true });
  renameSync(next, db);
}

/** 锁里做的那一段。回 false = 上一次启动还没有结果，再等等。 */
function step(files: ProgramFiles, db: string, self: number): boolean {
  const trial = files.trial(PROGRAM_BASE);
  // 等锁的这会儿，那一版已经站住了，或者别人已经退回了。
  if (!trial) return true;
  if (stillStarting(trial, self)) return false;
  const { version } = trial;
  if (trial.tries >= MAX_TRIES) {
    restore(db, files.dbCopy);
    files.rollBack(version, `${version} 没能起来，已经退回原来的版本和更新前的数据`);
    console.error(`[navi] ${version} 没能起来，已退回更新前的版本和数据`);
    return true;
  }
  if (!trial.tries) {
    try {
      backUp(db, files.dbCopy);
    } catch (error) {
      // 没有退路就不换过去。新版本一次都没起过，库还是原样。
      files.rollBack(version, `没有换到 ${version}：备份不了数据（${(error as Error).message}）`);
      console.error(`[navi] 备份不了数据，没有换到 ${version}：${(error as Error).message}`);
      return true;
    }
  }
  files.setTrial({ version, tries: trial.tries + 1, pid: self, startedAtMs: inspectProcess(self)?.startedAtMs ?? null });
  return true;
}

/** `self` 是启动脚本的 pid。回退出码：非 0 = 这次不许起。 */
export async function runProgramTrial(self: number, files = new ProgramFiles()): Promise<number> {
  const db = resolveNaviDbFile();
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    let busy = "上一次启动还没有结果";
    try {
      const lock = acquireMaintenanceLocks(resourceKeysFor(db, RUNS_DIR), "navi 更新后的启动");
      try {
        if (step(files, db, self)) return 0;
      } finally {
        lock.release();
      }
    } catch (error) {
      if (!(error instanceof NaviOnlineError || error instanceof MaintenanceLockError || error instanceof ResourceClaimError)) throw error;
      busy = error.message;
    }
    if (Date.now() > deadline) {
      console.error(`[navi] Hub 正在更新，这次没有启动：${busy}`);
      return 1;
    }
    await sleep(250);
  }
}

/**
 * 管理命令直接写库，服务在不在都能跑，所以也要在库上登记：不然它正跑着时备份了库，之后写的退回时会丢。正在试新版本时
 * 不许开始。`navi hub init` 自己握着维护锁，不走这里。
 */
export async function withDbInUse(run: () => Promise<number>): Promise<number> {
  if (!PROGRAM_BASE) return run();
  const files = new ProgramFiles();
  const keys = resourceKeysFor(resolveNaviDbFile(), RUNS_DIR);
  const presence = withResourceClaim(keys, "navi 管理命令", () =>
    files.trial(PROGRAM_BASE) ? null : registerNaviPresence(keys, { port: null, mode: "shared" }));
  if (!presence) {
    console.error("Hub 正在更新，等它起来再执行");
    return 1;
  }
  try {
    return await run();
  } finally {
    presence.release();
  }
}
