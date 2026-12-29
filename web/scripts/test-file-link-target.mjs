// 正文里「像路径的东西」怎么摆成工作区里的路径（components/fileLinkTarget.ts）。
// 跑:npm -w web run test:file-link-target
//
// 这一层只管形状，「有没有这个文件」由服务端答（lib/taskFileLocate.ts）。所以这里要钉住的是
// 两头：真写着文件的那几种写法都能摆出同一条相对路径；命令、标识符、网址一条都不送去问。
import assert from "node:assert/strict";
import { codeFilePath, deliveredHome, dirMentionPath, isLocalFileHref, isRelativePathText, linkFilePath } from "../src/components/fileLinkTarget.ts";
import { mentionedDirPaths, mentionsOf, rehypeMentions } from "../src/components/mentionedDirs.ts";

const TASK = "HFqtMKPd0e8Y";

// ── 行内代码：一律相对工作区根，行列号不算路径 ─────────────────────────────────────
for (const [text, expected] of [
  ["docs/款式管理/标准款式定稿后维护方案.md", "docs/款式管理/标准款式定稿后维护方案.md"],
  ["./docs/plan.md", "docs/plan.md"],
  ["server/src/file-routes.ts:42", "server/src/file-routes.ts"],
  ["server/src/file-routes.ts:42:7", "server/src/file-routes.ts"],
  ["server/src/file-routes.ts:42-60", "server/src/file-routes.ts"],
  ["web/src/a.tsx#L12-L20", "web/src/a.tsx"],
  ["AGENTS.md", "AGENTS.md"],
  ["package.json", "package.json"],
  ["server/src/", "server/src"],
  [`/Users/fjh/code/harness/.worktrees/${TASK}/docs/plan.md`, "docs/plan.md"],
  ["/Users/fjh/code/harness/.worktrees/OtherTask123/docs/plan.md", "/Users/fjh/code/harness/.worktrees/OtherTask123/docs/plan.md"],
  ["/tmp/out/report.html", "/tmp/out/report.html"],
  ["C:\\work\\out\\report.md", "C:\\work\\out\\report.md"],
  // 空格、括号是合法的文件名字符：有没有这个文件交给服务端答，这里不许先挡掉（审查第 1 轮 N1）。
  ["docs/release notes.md", "docs/release notes.md"],
  ["docs/plan(final).md", "docs/plan(final).md"],
  // 家目录原样交给服务端展开：成片常落在 `~/Movies`，在工作区外，由 locate 判本机打不打得开。
  ["~/Movies/navi-promo.mp4", "~/Movies/navi-promo.mp4"],
]) {
  assert.equal(codeFilePath(text, TASK), expected, `行内代码 ${text}`);
}

// 不像路径的：命令、调用、版本号、网址、别人的家目录、glob——一条都不去问。
for (const text of [
  "npm run build",
  "useWorktree=false",
  "fileView.openFile()",
  "v1.2",
  "1.0.3",
  "https://example.com/a.md",
  "~bob/notes/a.md",
  "src/**/*.ts",
  "--flag/x",
  "complete_task",
  "",
  "../outside.md",
]) {
  assert.equal(codeFilePath(text, TASK), null, `不该当成路径：${JSON.stringify(text)}`);
}

// ── 链接：相对路径按文档所在目录解，`..` 能往上爬但不能爬出工作区 ──────────────────────
assert.equal(linkFilePath("docs/plan.md", TASK), "docs/plan.md");
assert.equal(linkFilePath("plan.md", TASK, "docs/款式管理"), "docs/款式管理/plan.md");
assert.equal(linkFilePath("../README.md", TASK, "docs/款式管理"), "docs/README.md");
assert.equal(linkFilePath("../../../x.md", TASK, "docs/a"), null, "爬出工作区根的不要");
assert.equal(linkFilePath("shots/a%20b.png", TASK, "docs"), "docs/shots/a b.png", "目的地是 URL 编码的，解一次");
assert.equal(linkFilePath("docs/%E6%96%B9%E6%A1%88.md", TASK), "docs/方案.md");
assert.equal(linkFilePath("server/src/a.ts#L12", TASK), "server/src/a.ts");
assert.equal(linkFilePath("server/src/a.ts:12", TASK), "server/src/a.ts");
assert.equal(linkFilePath(`file:///Users/fjh/code/harness/.worktrees/${TASK}/docs/plan.md`, TASK), "docs/plan.md");
assert.equal(linkFilePath("file:///tmp/a.md", TASK), "/tmp/a.md");
for (const href of ["https://example.com/a.md", "//cdn.example.com/a.png", "#section", "?q=1", "mailto:a@b.c", "", undefined]) {
  assert.equal(linkFilePath(href, TASK), null, `链接 ${String(href)} 跟工作区无关`);
}

// ── Markdown 地址清理放过哪些：只放本机文件地址，可执行协议照样交给默认清理 ─────────────
// （放过之后 `[x](file:///…)` 才到得了 linkFilePath，审查第 1 轮 F2）
for (const url of ["file:///Users/a/x.md", "FILE:///tmp/a.md", "C:\\work\\a.md", "d:/work/a.md"]) {
  assert.equal(isLocalFileHref(url), true, `本机文件地址要原样留着：${url}`);
}
for (const url of ["javascript:alert(1)", "data:text/html,x", "vbscript:x", "https://example.com/a.md", "docs/a.md", "/Users/a/x.md"]) {
  assert.equal(isLocalFileHref(url), false, `不归这条放行：${url}`);
}

// ── 正文提到的目录：根上找不到的相对路径到它们下面找（「文件都在 `docs` 下：`design/a.html`」）──────
for (const [text, expected] of [
  ["docs", "docs"],
  ["docs/", "docs"],
  ["./docs/plans", "docs/plans"],
  [".github", ".github"],
  ["文档", "文档"],
  ["/srv/shared/docs", "/srv/shared/docs"],
  // 名字里带点号、空格、括号的目录：长得像文件或命令也照问，是不是目录由服务端答（审查第 1 轮）。
  ["docs/v2.beta", "docs/v2.beta"],
  ["conf.d", "conf.d"],
  ["design docs", "design docs"],
  ["docs(v2)", "docs(v2)"],
  ["--flag", null],
  ["https://example.com/docs", null],
]) assert.equal(dirMentionPath(text, TASK), expected, `当目录讲：${text}`);

for (const text of ["design/a.html", "./a.md", "a.md"]) assert.equal(isRelativePathText(text), true, text);
for (const text of ["/tmp/a.md", "~/a.md", "C:\\a.md", "file:///tmp/a.md"]) assert.equal(isRelativePathText(text), false, text);

{
  const text = (value) => ({ type: "text", value });
  const el = (tagName, children, properties = {}) => ({ type: "element", tagName, properties, children });
  const code = (value) => el("code", [text(value)]);
  const target = code("design/a.html");
  const inLink = code("--b");
  const fenced = code("vendor");
  rehypeMentions()({
    type: "root",
    children: [
      el("p", [code("far"), el("a", [text("文档目录")], { href: "near/" }), el("a", [inLink], { href: "https://example.com/b.ts" })]),
      el("pre", [fenced]),
      el("ul", [el("li", [target]), el("li", [code("after")]), el("li", [code("far")])]),
    ],
  });
  assert.deepEqual(
    mentionedDirPaths(mentionsOf(target), TASK, ""),
    ["near", "far", "after"],
    "前文里最近的排最前，后文垫底，重复的只算一次；代码块里的、网址都不算",
  );
  assert.deepEqual(
    mentionedDirPaths(mentionsOf(target), TASK, null),
    ["far", "after"],
    "文档的相对链接不归工作区解时（审查报告），链接不当目录用",
  );
  assert.equal(mentionsOf(inLink), undefined, "链接里的代码已有去处，不替它另找");
  assert.equal(mentionsOf(fenced), undefined);

  // 夹在中间的词再多，也不许把真提到的目录挤掉（审查第 1 轮）。
  const last = code("plans/b.md");
  rehypeMentions()({ type: "root", children: [code("docs"), ...Array.from({ length: 500 }, (_, i) => code(`field_${i}`)), last] });
  assert.ok(mentionedDirPaths(mentionsOf(last), TASK, "").includes("docs"));
}

// 成品文档里的：相对引用出不了它那一份；行内代码写的位置给了 `root` 就按它解。
{
  const home = `.navi-delivered/${TASK}.abc123`;
  assert.equal(deliveredHome(`${home}/docs`), home);
  assert.equal(deliveredHome(home), home);
  for (const dir of ["", "docs", null]) assert.equal(deliveredHome(dir), "");
  assert.equal(linkFilePath("../shots/a.png", TASK, `${home}/docs`), `${home}/shots/a.png`);
  assert.equal(linkFilePath("../../README.md", TASK, `${home}/docs`), null);
  assert.equal(codeFilePath("src/a.ts:3", TASK, home), `${home}/src/a.ts`);
  // 写的是交它那个任务的工作区里的绝对路径，不管哪种写法，也还是那一份里的；别的任务的照原样。
  const mate = ".navi-delivered/mate1.abc123";
  for (const [by, base] of [[TASK, home], ["mate1", mate]]) {
    const abs = `/r/.worktrees/${by}/site/index.html`;
    for (const text of [abs, `file://${abs}`]) {
      assert.equal(codeFilePath(text, TASK, base), `${base}/site/index.html`);
      assert.equal(linkFilePath(text, TASK, `${base}/docs`), `${base}/site/index.html`);
    }
  }
  assert.equal(codeFilePath(`/r/.worktrees/${TASK}/a.html`, TASK, mate), `/r/.worktrees/${TASK}/a.html`);
}

console.log("✓ file link target: 行内代码按工作区根、链接按文档目录摆正；行列号去掉；命令/网址/越界一条不送去问");
