// Hub 在网页上更新自己时落在盘上的那几个文件（docs/hub.md 10.6）：`<数据目录>/program/`。
//
//   current         两行：更新时 /opt 里装的那一版的真实路径、现在用 versions/ 下的哪一个。第一行和此刻 /opt 里的对不上，
//                   就是之后又手动装了别的版本，听手动装的
//   versions/       网页上装的那几版
//   trial           current 那一版还没证明自己起得来（program-launch.ts）。服务起好后由它自己删掉
//   rollback/       退回去要的：current（换之前的那份，没有就是退回 /opt 里的）、db（换之前的库）
//   failed          退回来之后写下是哪一版、为什么
//   failure.json    给网页看的「上次没更新成」
//
// current 和 trial 启动脚本 desktop/linux/bin/navi 也读。处理 trial、备份、退回的一直是 /opt 里装着的那一版，网页更新
// 换不掉它：这里改了格式，已经装好的 Hub 上的那一份不会跟着变。
import { constants, accessSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isOfficialVersion } from "@navi/shared/hub";
import { DATA_DIR } from "../paths.js";

/** `/opt` 里装着的那一版的真实路径。不是经那份脚本起的是空串。 */
export const PROGRAM_BASE = process.env.NAVI_PROGRAM_BASE ?? "";

/** `version` 对不上 current 的不作数：换到一半、退到一半停下的。`pid` 是最近一次试它的进程（启动脚本自己，exec 之后就是那个服务）。 */
export type Trial = { version: string; tries: number; pid: number; startedAtMs: number | null };

/**
 * 更新记录在，但读不出、写的不对，或者指着的那一版不见了。这时起哪一版、要不要备份、哪些能删都说不准：一律停下，不当成
 * 「没更新过」。只有文件确实不存在（ENOENT）、或者记着的 /opt 那一版已经换过，才算没有。
 */
export class ProgramStateError extends Error {
  constructor(file: string, why: string) {
    super(`更新记录 ${file} ${why}。修好它再启动；修不好就在 /opt 装上最新版，再把 ${dirname(file)} 挪开（先别删，里面可能有更新前的数据）`);
  }
}

export type ProgramFailure = { version: string; error: string; at: string };

export class ProgramFiles {
  readonly versions: string;
  /** 下载、解包、试跑都在这里，每次开始前清空。 */
  readonly staging: string;

  constructor(readonly dir = join(DATA_DIR, "program")) {
    this.versions = join(dir, "versions");
    this.staging = join(dir, "staging");
  }

  freshStaging(): void {
    rmSync(this.staging, { recursive: true, force: true });
    mkdirSync(this.staging, { recursive: true, mode: 0o700 });
  }

  clearStaging(): void {
    rmSync(this.staging, { recursive: true, force: true });
  }

  /** 解好的一版放进 versions/。那里已有同名的，是上次没用成留下的，换掉。 */
  install(from: string, name: string): string {
    const to = join(this.versions, name);
    mkdirSync(this.versions, { recursive: true, mode: 0o700 });
    rmSync(to, { recursive: true, force: true });
    renameSync(from, to);
    return to;
  }

  /**
   * 下次启动改用 versions/ 下的 `name`。先写 trial，最后才换 current：停在哪一步，下次起来的要么还是现在这一版，要么是
   * 还在试的新版本。库不在这里备份：这时服务还在收写入，备份要等它退出（program-launch.ts）。
   */
  switchTo(name: string, base: string): void {
    const rollback = join(this.dir, "rollback");
    const before = this.current(base) && this.read("current");
    rmSync(join(this.dir, "trial"), { force: true });
    rmSync(rollback, { recursive: true, force: true });
    mkdirSync(rollback, { mode: 0o700 });
    if (before) writeFileSync(join(rollback, "current"), before, { mode: 0o600 });
    rmSync(join(this.dir, "failed"), { force: true });
    this.setTrial({ version: name, tries: 0, pid: 0, startedAtMs: null });
    this.write("current", `${base}\n${name}\n`);
  }

  /** current 那一版还在试的话，试过几次、最近一次是哪个进程。 */
  trial(base: string): Trial | null {
    const text = this.read("trial");
    if (text === null) return null;
    const [, version, tries, pid, startedAtMs] = /^(\S+) (\d+) (\d+) (\d+)$/.exec(text) ?? [];
    if (!version) throw new ProgramStateError(join(this.dir, "trial"), "写的不对");
    if (version !== this.current(base)) return null;
    return { version, tries: Number(tries), pid: Number(pid), startedAtMs: Number(startedAtMs) || null };
  }

  setTrial({ version, tries, pid, startedAtMs }: Trial): void {
    this.write("trial", `${version} ${tries} ${pid} ${Math.round(startedAtMs ?? 0)}\n`);
  }

  /** 换之前的库，备份在这里。 */
  get dbCopy(): string {
    return join(this.dir, "rollback", "db");
  }

  /** 不用 `version` 了，退回换之前的那一版，写下为什么。 */
  rollBack(version: string, why: string): void {
    const before = this.read(join("rollback", "current"));
    this.write("failed", `${version}\n${why}\n`);
    if (before !== null) this.write("current", `${before}\n`);
    else rmSync(join(this.dir, "current"), { force: true });
    rmSync(join(this.dir, "trial"), { force: true });
  }

  /** 网页更新过来的话，现在用的是 versions/ 下的哪一个。之后又在 /opt 手动装了别的版本，这份就不作数。 */
  current(base: string): string | null {
    const text = this.read("current");
    if (text === null) return null;
    const file = join(this.dir, "current");
    const [on, name, ...more] = text.split("\n");
    if (!on || !name || more.length || !isOfficialVersion(name)) throw new ProgramStateError(file, "写的不对");
    if (on !== base) return null;
    try {
      accessSync(join(this.versions, name, "bin", "navi"), constants.X_OK);
    } catch (error) {
      throw new ProgramStateError(file, `指着的 ${name} 用不了（${(error as NodeJS.ErrnoException).code}）`);
    }
    return name;
  }

  /** 服务起好了：这一版站住了，从此不再退回。删不掉 trial 就抛：留着它，启动脚本会把开始收写入的服务退回去。 */
  confirm(): void {
    rmSync(join(this.dir, "trial"), { force: true });
  }

  /** 站住之后，旧版本和换之前的库都用不上了。 */
  tidy(base: string): void {
    const keep = this.current(base);
    rmSync(join(this.dir, "rollback"), { recursive: true, force: true });
    this.clearStaging();
    if (!existsSync(this.versions)) return;
    for (const name of readdirSync(this.versions)) if (name !== keep) rmSync(join(this.versions, name), { recursive: true, force: true });
  }

  /** 上次是退回来的：哪一版、为什么。 */
  rolledBack(): { version: string; why: string } | null {
    const [version, why] = this.read("failed")?.split("\n") ?? [];
    return version ? { version, why: why ?? "" } : null;
  }

  clearRolledBack(): void {
    rmSync(join(this.dir, "failed"), { force: true });
  }

  /** 只是给人看的，读不出不拦着服务起来。 */
  failure(): ProgramFailure | null {
    try {
      return JSON.parse(this.read("failure.json") ?? "null") as ProgramFailure | null;
    } catch (error) {
      console.error(`[navi] Hub：读不出上次没更新成的原因：${(error as Error).message}`);
      return null;
    }
  }

  setFailure(failure: ProgramFailure | null): void {
    if (!failure) return rmSync(join(this.dir, "failure.json"), { force: true });
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.write("failure.json", JSON.stringify(failure));
  }

  /** 写好再换上去：断电也不会留下半截的。 */
  private write(name: string, text: string): void {
    const next = join(this.dir, `${name}.next`);
    writeFileSync(next, text, { mode: 0o600 });
    renameSync(next, join(this.dir, name));
  }

  private read(name: string): string | null {
    const file = join(this.dir, name);
    try {
      return readFileSync(file, "utf8").trim();
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ENOENT") return null;
      throw new ProgramStateError(file, `读不出来（${code}）`);
    }
  }
}
