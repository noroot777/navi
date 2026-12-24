// 生成物归属的 git 那一半（非 git 共享目录那一半在 test-task-artifacts-concurrent.ts）。
//
// 共享仓库里的提交不自带归属：任务分支差异要核磁盘上这份是不是分支那一版；按时间找到的提交要核
// 磁盘上这份是其中哪一次落下的。按时间找到的提交在共享仓库里一律只是候选（谁提交的，时间证明
// 不了），区别只在卡片上说什么。这里钉：
//   1. 两个任务同时在主分支上提交：那一刻对方也在跑，点名；只有自己在跑时也只是候选；
//   2. 「它的提交动过这条路径」不等于「现在这份是它那一版」：之后被人提交改过、合并时解成了别人
//      那一版、回拨了日期的提交换了内容、同一条路径先在精确区间后在估出来的区间各提交一次——
//      都不能当成确定；
//   3. 任务分支差异证明文件是它做的；磁盘上这份不是分支那一版时另标「后来又改过」；
//   4. 亲手写下且一字未变的，在 git 仓库里一样直接认；
//   5. 比不了（过滤器坏了、不是普通文件）是「核对不了」，历史里那份内容对象丢了照样比得出来——
//      都不能说成「后来又改过」；
//   6. 验收后 worktree 和分支都清理了，按验收时冻结的那一段认，不再拿估出来的时间去猜。
// 跑：npm -w server run test:task-artifacts-evidence
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseTmpDb, requireTmpDb } from "./tmp-db.js";

const tmp = mkdtempSync(join(tmpdir(), "navi-artifacts-evidence-"));
process.env.NAVI_DB = join(tmp, "ash.db");
requireTmpDb("task-artifacts-evidence");
const stage = realpathSync(tmp);

try {
  const { db, ensureSchema } = await import("../src/db/index.js");
  await ensureSchema();
  const { projects, sessions, sessionTurns, tasks } = await import("../src/db/schema.js");
  const { recordTaskWrites } = await import("../src/task-writes.js");
  const { readTaskArtifacts } = await import("../src/task-artifacts.js");
  const { contentDigest } = await import("../src/file-digest.js");
  const iso = (at: Date) => at.toISOString();
  const minutes = (base: Date, n: number) => new Date(base.getTime() + n * 60 * 1000);
  const T = new Date(Date.now() - 3 * 60 * 60 * 1000);
  /** 第 k 个场景的起点。各场景错开两天：「那一刻还有没有别的任务在跑」问的是整台机器，不分仓库。 */
  const sceneAt = (k: number) => minutes(T, -k * 2 * 24 * 60);

  const runTask = async (id: string, start: Date, end: Date, dir: string, project: string, extra: Partial<typeof tasks.$inferInsert> = {}) => {
    await db.insert(tasks).values({
      id, projectId: project, title: id, body: "-", mode: "single", status: "done",
      agentType: "claude", useWorktree: false, createdAt: iso(start), updatedAt: iso(end), ...extra,
    });
    await db.insert(sessions).values({
      id: `s-${id}`, taskId: id, role: "main", agentType: "claude", executor: "claude",
      cwd: dir, startedAt: iso(start), endedAt: iso(end), turnStartedAt: iso(start), exitStatus: 0,
      cliSessionId: `cli-${id}`, commandLine: "claude -p", activeMs: end.getTime() - start.getTime(),
      turnsStarted: 1, turnsBase: 0, turnsBaseApprox: false, turnsLost: 0,
    });
    await db.insert(sessionTurns).values({
      id: `t-${id}`, sessionId: `s-${id}`, taskId: id, cwd: dir, startedAt: iso(start), endedAt: iso(end),
    });
  };
  /** 一个仓库：提交时可以指定提交时刻。 */
  const gitRepoAt = async (name: string) => {
    const repo = join(stage, name);
    mkdirSync(repo, { recursive: true });
    const git = (args: string[], at?: Date) => execFileSync("git", ["-C", repo, ...args], {
      env: { ...process.env, ...(at ? { GIT_AUTHOR_DATE: iso(at), GIT_COMMITTER_DATE: iso(at) } : {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "t@t"]);
    git(["config", "user.name", "t"]);
    const put = (rel: string, content: string) => {
      mkdirSync(join(repo, rel, ".."), { recursive: true });
      writeFileSync(join(repo, rel), content);
    };
    const commit = (rel: string, content: string, at: Date) => {
      put(rel, content);
      git(["add", rel]);
      git(["commit", "-q", "-m", rel], at);
    };
    await db.insert(projects).values({ id: name, name, repoPath: repo, createdAt: iso(T) });
    const root = { path: repo, branch: "main", gitRepo: true, source: "repo" as const, repo, projectId: name };
    const read = async (id: string) => {
      const got = await readTaskArtifacts(id, root, null);
      assert.equal(got.error, null, `${id} 读得通：${got.error}`);
      return got;
    };
    const conf = async (id: string, rel: string) => {
      const hit = (await read(id)).artifacts.find((artifact) => artifact.path === rel);
      if (!hit) return null;
      const state = hit.confidence === "exact" ? (hit.revised ? "revised" : "exact") : hit.doubt ?? "approx";
      return hit.unverified ? `${state}?` : state;
    };
    /** 只删这份内容对象，提交和树都留着。 */
    const dropBlob = (spec: string) => {
      const id = String(git(["rev-parse", spec])).trim();
      rmSync(join(repo, ".git/objects", id.slice(0, 2), id.slice(2)));
    };
    return { root, repo, git, put, commit, read, conf, dropBlob };
  };

  // ── 1. 两个任务同时在主分支上提交 ───────────────────────────────────────────
  const S0 = sceneAt(0);
  const both = await gitRepoAt("both");
  await runTask("GitA00000001", S0, minutes(S0, 40), both.repo, "both");
  await runTask("GitB00000002", minutes(S0, 10), minutes(S0, 50), both.repo, "both");
  both.commit("a/早.png", "A early", minutes(S0, 5));
  both.commit("a/out.png", "A out", minutes(S0, 20));
  both.commit("b/late.png", "B late", minutes(S0, 45));
  // B 在两边都在跑的时候改了 A 早先提交的图，还没提交。
  both.put("a/早.png", "B edit, not committed");
  utimesSync(join(both.repo, "a/早.png"), minutes(S0, 25), minutes(S0, 25));
  assert.equal(await both.conf("GitA00000001", "a/out.png"), "concurrent", "提交那一刻 B 也在：分不出是谁的");
  assert.equal(await both.conf("GitB00000002", "a/out.png"), "concurrent");
  assert.equal(await both.conf("GitB00000002", "b/late.png"), "timed", "A 收工之后只有 B 在跑：不点名，仍是候选");
  assert.equal(await both.conf("GitA00000001", "b/late.png"), null);
  // 文件名里什么字节都可能有，提交日志里照样原样认出来。
  for (const name of ["b/r\x01p.html", "b/\n:换行.html", 'b/"引号".html']) {
    both.commit(name, name, minutes(S0, 46));
    assert.equal(await both.conf("GitB00000002", name), "timed", JSON.stringify(name));
  }
  assert.equal(await both.conf("GitA00000001", "a/早.png"), "concurrent", "现在这份是两边都在时改出来的未提交版本：按改动那一刻认");

  // ── 2. 「动过这条路径」不等于「现在这份是它那一版」 ──────────────────────────
  // 2a. A 收工之后被别人提交改过。
  const S1 = sceneAt(1);
  const after = await gitRepoAt("after");
  await runTask("AfterA000003", S1, minutes(S1, 40), after.repo, "after");
  after.commit("a/v.png", "A version", minutes(S1, 5));
  after.commit("a/v.png", "someone later", minutes(S1, 90));
  assert.equal(await after.conf("AfterA000003", "a/v.png"), "version", "现在这份不是 A 那次提交落下的：候选，也不从面板上抹掉");

  // 2b. 合并时把冲突解成了别人那一版：合并提交默认不列路径，按时间只找得到 A 的那次提交。
  const S2 = sceneAt(2);
  const merge = await gitRepoAt("merge");
  merge.commit("a/v.html", "base", minutes(S2, -120));
  merge.git(["checkout", "-q", "-b", "side"]);
  merge.commit("a/v.html", "B version", minutes(S2, -60));
  merge.git(["checkout", "-q", "main"]);
  await runTask("MergeA000004", S2, minutes(S2, 40), merge.repo, "merge");
  merge.commit("a/v.html", "A version", minutes(S2, 5));
  try {
    merge.git(["merge", "-q", "--no-edit", "side"], minutes(S2, 20));
  } catch {
    // 冲突是预期内的：手工解成 B 那一版。
  }
  merge.put("a/v.html", "B version");
  merge.git(["add", "a/v.html"]);
  merge.git(["commit", "-q", "--no-edit"], minutes(S2, 20));
  assert.equal(await merge.conf("MergeA000004", "a/v.html"), "version",
    "A 在区间里提交过这条路径，可磁盘上是合并时解成的 B 那一版：不能按「最晚那次是 A 的」认成确定");

  // 2c. 之后有人提交了另一版、日期却回拨到 A 开工之前。
  const S3 = sceneAt(3);
  const back = await gitRepoAt("backdated");
  await runTask("BackA0000005", S3, minutes(S3, 40), back.repo, "backdated");
  back.commit("a/w.html", "A version", minutes(S3, 5));
  back.commit("a/w.html", "replaced later", minutes(S3, -100));
  utimesSync(join(back.repo, "a/w.html"), minutes(S3, 10), minutes(S3, 10));
  assert.equal(await back.conf("BackA0000005", "a/w.html"), "version", "磁盘上这份是回拨了日期的那次提交落下的");

  // 2d. 同一条路径先在精确区间、后在估出来的区间各提交一次，磁盘上是后一次那份。
  const S4 = sceneAt(4);
  const mix = await gitRepoAt("mixed");
  await runTask("MixA00000006", S4, minutes(S4, 20), mix.repo, "mixed");
  // 第二条会话没有逐回合记录：它的区间是从会话起止推断出来的。
  await db.insert(sessions).values({
    id: "s-MixA00000006-2", taskId: "MixA00000006", role: "main", agentType: "claude", executor: "claude",
    cwd: mix.repo, startedAt: iso(minutes(S4, 30)), endedAt: iso(minutes(S4, 40)), exitStatus: 0,
    cliSessionId: "cli-mix-2", commandLine: "claude -p", turnsStarted: 0, turnsBase: 0, turnsBaseApprox: false, turnsLost: 0,
  });
  mix.commit("c/z.html", "first", minutes(S4, 5));
  mix.commit("c/z.html", "second", minutes(S4, 35));
  assert.equal(await mix.conf("MixA00000006", "c/z.html"), "estimated", "磁盘上是估出来的区间里那次提交落下的");
  mix.commit("c/y.html", "only exact", minutes(S4, 6));
  assert.equal(await mix.conf("MixA00000006", "c/y.html"), "timed", "对照：磁盘上就是精确区间里那一版——不是「后来被改过」也不是「时间是估的」");
  // 别人后来提交过一版，又有人把它改回来、还没提交：现在这份仍是它那一版。
  mix.commit("c/x.html", "mine", minutes(S4, 7));
  mix.commit("c/x.html", "theirs", minutes(S4, 60));
  mix.put("c/x.html", "mine");
  assert.equal(await mix.conf("MixA00000006", "c/x.html"), "timed");
  mix.dropBlob("HEAD:c/y.html");
  assert.equal(await mix.conf("MixA00000006", "c/y.html"), "timed", "那次提交的内容对象丢了，编号还在：不能说成不是它那一版");

  // ── 3. 任务分支差异：文件是它做的，内容核不上另说 ─────────────────────────────
  // 任务的 worktree 清理掉了、分支还在，面板退回主仓展示。主仓里这条路径后来被提交成了另一版。
  const S5 = sceneAt(5);
  const branch = await gitRepoAt("branchrepo");
  branch.commit("README.md", "base", minutes(S5, -10));
  branch.commit("a/旧稿.html", "<p>an old draft</p>", minutes(S5, -9));
  branch.git(["checkout", "-q", "-b", "navi/Branch00"]);
  branch.put("a/report.html", "<p>A version</p>");
  branch.put("a/keep.png", "keep");
  branch.git(["rm", "-q", "a/旧稿.html"]);
  branch.git(["add", "."]);
  branch.git(["commit", "-q", "-m", "A"]);
  branch.git(["checkout", "-q", "main"]);
  branch.put("a/report.html", "<p>B version</p>");
  branch.put("a/keep.png", "keep");
  branch.git(["add", "."]);
  branch.git(["commit", "-q", "-m", "B"], minutes(S5, -5));
  await runTask("Branch000007", S5, minutes(S5, 30), branch.repo, "branchrepo", { mergeTargetBranch: "main" });
  assert.equal(await branch.conf("Branch000007", "a/keep.png"), "exact", "磁盘上这份就是分支那一版：分支证明照旧成立");
  assert.equal(await branch.conf("Branch000007", "a/report.html"), "revised", "它的分支上有这份报告，磁盘上却是别人提交的另一版：是它做的，后来又改过");
  // 同一段里删过文件时，认改名要读新文件的内容；读不到也不能让整段都读不出来。
  // 历史里那份内容对象丢了（仓库损坏、浅取）：编号还记在树里，一样比得出来。
  branch.dropBlob("navi/Branch00:a/keep.png");
  branch.dropBlob("navi/Branch00:a/report.html");
  assert.equal(await branch.conf("Branch000007", "a/keep.png"), "exact");
  assert.equal(await branch.conf("Branch000007", "a/report.html"), "revised");

  // ── 4. 亲手写下的，在 git 仓库里一样直接认 ───────────────────────────────────
  // 两个任务同时在跑，A 亲手写了一份网页并提交：提交那一刻 B 在场，但内容就是 A 写下的那份。
  const S6 = sceneAt(6);
  const hand = await gitRepoAt("hand");
  await runTask("HandA0000008", S6, minutes(S6, 40), hand.repo, "hand");
  await runTask("HandB0000009", S6, minutes(S6, 40), hand.repo, "hand");
  hand.put("site/index.html", "<p>A wrote this</p>");
  const abs = join(hand.repo, "site/index.html");
  await recordTaskWrites("HandA0000008", "s-HandA0000008", { kind: "writes", paths: [abs], digests: { [abs]: contentDigest("<p>A wrote this</p>")! } }, iso(minutes(S6, 10)));
  hand.git(["add", "site/index.html"]);
  hand.git(["commit", "-q", "-m", "site"], minutes(S6, 12));
  assert.equal(await hand.conf("HandA0000008", "site/index.html"), "exact", "亲手写下、一字未变：不问那一刻还有谁");
  assert.equal(await hand.conf("HandB0000009", "site/index.html"), null, "现在这份正是 A 亲手写下的：B 那边不列");
  // 仓库里本来就有、写过一遍又跟原来一样的：是它写的，但不是它新做的。
  const S6b = sceneAt(8);
  hand.commit("site/旧说明.md", "same", minutes(S6b, -30));
  await runTask("HandC0000016", S6b, minutes(S6b, 40), hand.repo, "hand");
  const old = join(hand.repo, "site/旧说明.md");
  await recordTaskWrites("HandC0000016", "s-HandC0000016", { kind: "writes", paths: [old], digests: { [old]: contentDigest("same")! } }, iso(minutes(S6b, 10)));
  const kept = (await hand.read("HandC0000016")).artifacts.find((a) => a.path === "site/旧说明.md");
  assert.deepEqual([kept?.confidence, kept?.edited], ["exact", true]);

  // ── 5. 验收之后：按冻结的那一段认 ─────────────────────────────────────────────
  // worktree 和分支随验收清理，面板退到主仓展示；会话的工作目录已经不在了，区间全是估出来的。
  // 同一段时间里另一个任务也往主仓提交、也往被忽略的目录里写。
  const S7 = sceneAt(7);
  const done = await gitRepoAt("done");
  done.put(".gitignore", "output/\n");
  done.put("README.md", "base");
  done.put("旧图.png", "old");
  done.git(["add", "."]);
  done.git(["commit", "-q", "-m", "base"], minutes(S7, -60));
  const head = () => String(done.git(["rev-parse", "HEAD"])).trim();
  const base = head();
  done.git(["checkout", "-q", "-b", "navi/Accepted"]);
  done.put("README.md", "base\n+ 一行说明");
  done.put("out/海报.png", "poster");
  done.put("out/方案.md", "plan");
  done.git(["mv", "旧图.png", "改名.png"]);
  done.git(["add", "."]);
  done.git(["commit", "-q", "-m", "任务做的"], minutes(S7, 5));
  done.git(["checkout", "-q", "main"]);
  done.git(["merge", "-q", "--no-ff", "--no-edit", "navi/Accepted"], minutes(S7, 20));
  const merged = head();
  done.git(["branch", "-q", "-D", "navi/Accepted"]);
  done.commit("other/别人的.png", "someone else", minutes(S7, 10));
  done.put("output/别人渲染的.png", "render");
  utimesSync(join(done.repo, "output/别人渲染的.png"), minutes(S7, 10), minutes(S7, 10));
  done.commit("out/方案.md", "plan, revised later", minutes(S7, 90));
  const accepted = { useWorktree: true, stage: "accepted", mergeTargetBranch: "main", acceptedBaseCommit: base, acceptedMergeCommit: merged } as const;
  const gone = join(done.repo, ".worktrees", "Accepted0010");
  await runTask("Accepted0010", S7, minutes(S7, 30), gone, "done", accepted);
  const settled = await done.read("Accepted0010");
  assert.deepEqual(
    Object.fromEntries(settled.artifacts.map((a) => [a.path, [a.confidence, a.edited ?? false, a.revised ?? false]])),
    {
      "README.md": ["exact", true, false],
      "out/海报.png": ["exact", false, false],
      "out/方案.md": ["exact", false, true],
      "改名.png": ["exact", true, false],
    },
    "合入的那几个都是确定的，新建和改过分得开；同一段时间里别人的东西一个都不混进来",
  );
  assert.deepEqual(settled.incomplete, [], "交付了什么有记录可查，没什么「算不准」可说");
  // 核对不了 ≠ 一致，也 ≠ 不一致：转换过滤器起不来、内容又跟原来的字节对不上，照样是它做的，
  // 但要说一声核对不了。字节一个没动的不受过滤器影响。
  done.git(["config", "filter.broken.clean", "false"]);
  done.git(["config", "filter.broken.required", "true"]);
  done.put(".git/info/attributes", "*.md filter=broken\n");
  const blind = Object.fromEntries((await done.read("Accepted0010")).artifacts.map((a) => [a.path, a]));
  assert.deepEqual([blind["out/方案.md"]?.confidence, blind["out/方案.md"]?.unverified, blind["out/方案.md"]?.revised], ["exact", true, undefined]);
  assert.equal(blind["out/海报.png"]?.unverified, undefined, "一个核对不了的不连累同批别的");
  assert.deepEqual([blind["README.md"]?.unverified, blind["README.md"]?.revised], [undefined, undefined], "字节跟它那一版一样，不用过滤器也认得出来");
  // 按时间找到的提交同一条规矩：不能把「核对不了」说成「不是它那一版」。
  await runTask("BlindShare12", S7, minutes(S7, 30), done.repo, "done", { mergeTargetBranch: null });
  // 这时 `git status` 自己也读不成，面板另有一句 error，所以不走上面那个要求没有 error 的 `read`。
  const blindShare = await readTaskArtifacts("BlindShare12", done.root, null);
  assert.ok(blindShare.error?.includes("读工作区改动失败"));
  const shared = blindShare.artifacts.find((a) => a.path === "out/方案.md");
  assert.deepEqual([shared?.doubt, shared?.unverified], ["version", true]);
  done.put(".git/info/attributes", "");
  const odd = "out/换\n行.html";
  done.commit(odd, "<p>odd</p>", minutes(S7, 95));
  await runTask("OddName00013", S7, minutes(S7, 30), gone, "done", { ...accepted, acceptedMergeCommit: head() });
  assert.equal(await done.conf("OddName00013", odd), "exact", "文件名带换行也核得了");
  // 换行规则是提交之后才加的：转换后的编号变了，文件没动过。
  done.commit("out/换行.html", "<p>\r\n</p>", minutes(S7, 96));
  done.put(".git/info/attributes", "*.html text eol=lf\n");
  // 符号链接在 git 里记的是指向哪儿，不是文件内容。
  symlinkSync("海报.png", join(done.repo, "out/封面.png"));
  done.git(["add", "out/封面.png"]);
  done.git(["commit", "-q", "-m", "link"], minutes(S7, 97));
  done.dropBlob(`${merged}:out/海报.png`);
  await runTask("Blobs0000015", S7, minutes(S7, 30), gone, "done", { ...accepted, acceptedMergeCommit: head() });
  assert.deepEqual(
    [await done.conf("Blobs0000015", "out/换行.html"), await done.conf("Blobs0000015", "out/封面.png"), await done.conf("Blobs0000015", "out/海报.png")],
    ["exact", "exact?", "exact"],
    "没改过的一个都不许说成「后来又改过」",
  );
  done.put(".git/info/attributes", "");
  // 双引号开头的名字：不能去读引号里那个名字的文件，把别人的内容当成它的。
  done.put("plain", "original");
  done.commit('"plain".html', "original", minutes(S7, 98));
  await runTask("Quoted000017", S7, minutes(S7, 30), gone, "done", { ...accepted, acceptedMergeCommit: head() });
  assert.equal(await done.conf("Quoted000017", '"plain".html'), "exact");
  done.put('"plain".html', "changed");
  assert.equal(await done.conf("Quoted000017", '"plain".html'), "revised");

  // 有验收记录却读不出来：退回按时间找，但原因要说。
  await runTask("LostSnap0014", S7, minutes(S7, 30), gone, "done", { ...accepted, acceptedMergeCommit: "0".repeat(39) + "1" });
  assert.ok((await done.read("LostSnap0014")).incomplete.some((note) => note.includes("无法读取验收时保存的提交")));

  // 对照：没有验收快照的同一条任务，只能退回按时间猜。
  await runTask("NoRecord0011", S7, minutes(S7, 30), join(done.repo, ".worktrees", "NoRecord0011"), "done", { ...accepted, acceptedMergeCommit: null });
  assert.equal(await done.conf("NoRecord0011", "output/别人渲染的.png"), "estimated");
  assert.ok(!(await done.read("NoRecord0011")).incomplete.some((note) => note.includes("无法读取")), "本来就没有记录，不是读取失败");

  console.log("✓ task artifacts(git): 按时间找到的提交都是候选（同时在跑的点名）；内容不是它那一版的标「后来被改过」；分支证明核版本；亲手写下的直接认；验收之后按冻结的那一段认");
} finally {
  await releaseTmpDb();
  rmSync(stage, { recursive: true, force: true });
}
