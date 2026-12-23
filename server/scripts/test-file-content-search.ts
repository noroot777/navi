// 文件面板里搜内容（server/src/file-content-search.ts）。
//
// 钉的是「文件树里看得见的就搜得到」：新写还没 add 的、已跟踪但名字被 .gitignore 挡着的都算；
// 被忽略的只在开了开关时才搜；非 git 目录同样能用。另外查询是字面量，不是正则也不是参数。
// 跑：npm -w server run test:file-content-search
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchFileContents, type ContentSearchResult } from "../src/file-content-search.js";
import { searchWorkspaceFiles } from "../src/file-search.js";

const stage = mkdtempSync(join(tmpdir(), "navi-content-search-"));
const repo = join(stage, "repo");
const plain = join(stage, "plain");
const put = (root: string, path: string, text: string) => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};
const paths = (result: ContentSearchResult) => result.files.map((file) => file.path);

try {
  put(repo, ".gitignore", "dist/\nnode_modules/\n");
  put(repo, "src/tracked.ts", "const a = 1;\n\n    const Needle = 2;\n");
  put(repo, "src/中文 名.md", "第一行\n这里有找得到的字\n");
  put(repo, "dist/kept.js", "needle\n");
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "add", "-f", "dist/kept.js"]);
  put(repo, "src/fresh.ts", "needle\n");
  put(repo, "dist/output.js", "needle\n");
  put(repo, "node_modules/junk/index.js", "needle\n");
  put(repo, "literal.txt", "a.*b\naxxb\n--version\nx:1:y\n");
  put(repo, "wide.txt", `${"左".repeat(500)}needlewide${"右".repeat(500)}\n`);
  put(repo, "binary.bin", "needle\0needle\n");

  const inRepo = (query: string, includeIgnored = false) => searchFileContents(repo, { gitRepo: true, query, includeIgnored });

  // ── 树里看得见的都搜得到，被忽略的不给 ──
  const found = await inRepo("nEEdle");
  assert.deepEqual(paths(found), ["dist/kept.js", "src/fresh.ts", "src/tracked.ts", "wide.txt"]);
  assert.equal(found.truncated, false);
  assert.deepEqual(
    found.files.find((file) => file.path === "src/tracked.ts"),
    { path: "src/tracked.ts", name: "tracked.ts", dir: "src", matches: [{ line: 3, text: "const Needle = 2;" }] },
    "行号对、去掉缩进、大小写不论",
  );

  // ── 开了开关才搜被忽略的；node_modules 任何时候都不搜 ──
  const withIgnored = paths(await inRepo("needle", true));
  assert.ok(withIgnored.includes("dist/output.js"));
  assert.ok(!withIgnored.some((path) => path.startsWith("node_modules/")));

  // ── 查询是字面量：不当正则，也不当 git 的参数 ──
  assert.deepEqual((await inRepo("a.*b")).files.map((file) => file.matches), [[{ line: 1, text: "a.*b" }]]);
  assert.deepEqual((await inRepo("--version")).files.map((file) => file.matches), [[{ line: 3, text: "--version" }]]);
  assert.deepEqual((await inRepo("x:1:y")).files.map((file) => file.matches), [[{ line: 4, text: "x:1:y" }]]);

  // ── 中文内容、带空格的中文路径 ──
  assert.deepEqual(paths(await inRepo("找得到")), ["src/中文 名.md"]);

  // ── 长行只留命中附近那段，命中的字必须在里面 ──
  const wide = (await inRepo("needlewide")).files[0]!.matches[0]!.text;
  assert.ok(wide.length <= 201 && wide.slice(0, 40).includes("needlewide"), wide);

  put(repo, "word.ts", "export const wordy = 1;\n");
  assert.equal((await inRepo("wordy")).files[0]!.matches[0]!.text, "…const wordy = 1;", "从词的开头截");
  put(repo, "fold.txt", `${"İ".repeat(30)}foldword\n`);
  assert.equal((await inRepo("foldword")).files[0]!.matches[0]!.text, `…${"İ".repeat(12)}foldword`, "转小写会变长的字不能把下标带歪");

  // ── 没有命中、空查询都是空表，不是错误 ──
  assert.deepEqual(await inRepo("绝对没有这几个字"), { files: [], truncated: false });
  assert.deepEqual(await inRepo("  "), { files: [], truncated: false });

  // ── 命中太多：截断并承认 ──
  for (let index = 0; index < 20; index += 1) put(repo, `many/${index}.txt`, "flood\n".repeat(50));
  const flood = await inRepo("flood");
  assert.equal(flood.truncated, true);
  assert.equal(flood.files.reduce((sum, file) => sum + file.matches.length, 0), 300);
  assert.ok(flood.files.every((file) => file.matches.length <= 30), "一个文件不能占满整张表");

  // ── 非 git 目录 ──
  put(plain, "notes/plan.md", "一\nneedle\n");
  put(plain, "node_modules/junk/index.js", "needle\n");
  const walked = await searchFileContents(plain, { gitRepo: false, query: "needle" });
  assert.deepEqual(walked.files.map((file) => [file.path, file.matches[0]?.line]), [["notes/plan.md", 2]]);

  // ── 对方走了就停 ──
  const gone = await searchFileContents(repo, { gitRepo: true, query: "needle", signal: AbortSignal.abort() });
  assert.equal(gone.truncated, true);

  // ── 按文件名搜：面板没开「显示被忽略的」时不给被忽略的 ──
  const names = async (includeIgnored?: boolean) =>
    (await searchWorkspaceFiles(repo, { query: "output", includeIgnored })).hits.map((hit) => hit.path);
  assert.deepEqual(await names(false), []);
  assert.deepEqual(await names(), ["dist/output.js"], "`@` 引用不传这一项，照旧找得到");

  console.log("file-content-search: ok");
} finally {
  rmSync(stage, { recursive: true, force: true });
}
