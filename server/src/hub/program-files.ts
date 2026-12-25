// Hub 在网页上更新自己时落在盘上的那几个文件（docs/hub.md 10.6）：`<数据目录>/program/`。
//
// 读它们、决定起哪一版、起不来时退回去的是启动脚本 desktop/linux/bin/navi，格式说明也在那里。用的是 /opt 里装着的那
// 一份脚本，网页更新换不掉它：这里改了格式，已经装好的 Hub 上的脚本不会跟着变。
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../paths.js";

/** `/opt` 里装着的那一版的真实路径。不是经那份脚本起的是空串。 */
export const PROGRAM_BASE = process.env.NAVI_PROGRAM_BASE ?? "";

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
   * 下次启动改用 versions/ 下的 `name`。先把退路备齐，再写 trial，最后才换 current：停在哪一步，下次起来的要么还是
   * 现在这一版，要么是带着完整退路的新版本。
   */
  switchTo(name: string, base: string, db: { path: string; copy: string }): void {
    const rollback = join(this.dir, "rollback");
    rmSync(join(this.dir, "trial"), { force: true });
    rmSync(rollback, { recursive: true, force: true });
    mkdirSync(rollback, { mode: 0o700 });
    renameSync(db.copy, join(rollback, "db"));
    writeFileSync(join(rollback, "db-path"), `${db.path}\n`);
    if (this.current(base)) copyFileSync(join(this.dir, "current"), join(rollback, "current"));
    rmSync(join(this.dir, "failed"), { force: true });
    writeFileSync(join(this.dir, "trial"), "0\n");
    writeFileSync(join(this.dir, "current.next"), `${base}\n${name}\n`);
    renameSync(join(this.dir, "current.next"), join(this.dir, "current"));
  }

  /** 网页更新过来的话，现在用的是 versions/ 下的哪一个。之后又在 /opt 手动装了别的版本，这份就不作数。 */
  current(base: string): string | null {
    const [on, name] = this.read("current")?.split("\n") ?? [];
    return on === base && name && existsSync(join(this.versions, name)) ? name : null;
  }

  /** 服务起好了：这一版站住了，不再退回。旧版本和换之前的库都用不上了。 */
  confirm(base: string): void {
    rmSync(join(this.dir, "trial"), { force: true });
    rmSync(join(this.dir, "rollback"), { recursive: true, force: true });
    this.clearStaging();
    const keep = this.current(base);
    if (!existsSync(this.versions)) return;
    for (const name of readdirSync(this.versions)) if (name !== keep) rmSync(join(this.versions, name), { recursive: true, force: true });
  }

  /** 启动脚本退回来时留下的：哪一版没起来。读完就删，由调用方记成 failure。 */
  takeRolledBack(): string | null {
    const name = this.read("failed");
    rmSync(join(this.dir, "failed"), { force: true });
    return name || null;
  }

  failure(): ProgramFailure | null {
    try {
      return JSON.parse(this.read("failure.json") ?? "null") as ProgramFailure | null;
    } catch {
      return null;
    }
  }

  setFailure(failure: ProgramFailure | null): void {
    const file = join(this.dir, "failure.json");
    if (!failure) return rmSync(file, { force: true });
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(failure));
  }

  private read(name: string): string | null {
    try {
      return readFileSync(join(this.dir, name), "utf8").trim();
    } catch {
      return null;
    }
  }
}
