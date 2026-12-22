import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";
import { waitUntil } from "./wait-until.mjs";

// 会话最后那一行说冲突（task-detail/ConflictLine.tsx、PrerequisiteWait.tsx）：
// - 和目标分支有冲突：说和谁、点开看文件、「让它解」；按下去到答复之前按不了第二下；被拒时说出服务端那句；
//   交出去之后改说「正在解决冲突」、收起键；没送到 / 没解掉说原因、键还在；只读视图只说不给键；
// - 前置合不到一起：正在解时说「正在解和谁的冲突，解完审过会自动开工」，名字点得过去；解过一次没成才有「再解一次」。
const web = await startWebServer();
let browser;
try {
  browser = await launchChrome();
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const posts = [];
  let gate = null;
  let refusal = null;
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    posts.push(`${route.request().method()} ${path}`);
    if (gate) await gate.promise;
    await route.fulfill({ status: refusal ? 409 : 200, contentType: "application/json", body: JSON.stringify(refusal ? { error: refusal } : { ok: true }) });
  });
  await page.goto(`${web.origin}/scripts/fixtures/conflict-line.html`);
  await page.waitForFunction(() => typeof window.pushStage === "function");
  const push = (stage) => page.evaluate((next) => window.pushStage(next), stage);
  const line = page.locator(".conflict-line");
  const solve = page.getByRole("button", { name: "让它解", exact: true });
  const conflict = (handoff) => ({ targetBranch: "main", conflictFiles: ["src/a.ts", "src/b.ts"], handoff: handoff ? { at: "2026-12-22T00:00:00Z", note: null, ...handoff } : null });

  assert.equal(await line.count(), 0, "没有冲突：什么都不显示");
  await push({ conflict: conflict(null) });
  await page.getByText("和 main 有冲突", { exact: true }).waitFor();
  assert.equal(await page.getByText("src/a.ts").count(), 0, "文件收着");
  await page.getByText("和 main 有冲突", { exact: true }).click();
  await page.getByText("src/b.ts", { exact: true }).waitFor();

  gate = Promise.withResolvers();
  await solve.click();
  await page.locator(".conflict-line button[aria-busy]").waitFor();
  assert.equal(await solve.isDisabled(), true, "答复之前按不了第二下");
  gate.resolve();
  gate = null;
  await waitUntil(() => posts.length === 1, "发出一次");
  assert.deepEqual(posts, ["POST /api/tasks/t-1/merge-conflict/handoff"]);

  await push({ conflict: conflict({ state: "queued" }) });
  await page.getByText("已交给它，等它接手", { exact: true }).waitFor();
  assert.equal(await solve.count(), 0);
  await push({ conflict: conflict({ state: "working" }) });
  await page.getByText("正在解决冲突", { exact: true }).waitFor();
  assert.equal(await solve.count(), 0);
  await push({ conflict: conflict({ state: "failed", note: "所在分组已暂停" }) });
  await page.getByText("没送到：所在分组已暂停", { exact: true }).waitFor();
  refusal = "和 main 已经没有冲突了";
  await solve.click();
  await waitUntil(async () => (await page.getByTestId("notice").innerText()) === refusal, "被拒时说出来");
  refusal = null;
  await push({ conflict: conflict({ state: "ended" }), readOnly: true });
  await page.getByText("上一轮没解掉", { exact: true }).waitFor();
  assert.equal(await solve.count(), 0, "只读视图不给键");

  const view = (over) => ({ prerequisites: [], dependents: [], waiting: true, holdup: null, blocked: null, conflict: null, launched: false, ...over });
  const link = (over) => ({ taskId: "t-a", title: "前置甲", step: "resolving", round: null, movedOn: false, ...over });
  await push({ prerequisites: view({ prerequisites: [link({ resolving: { with: ["「前置乙」"], review: true } }), link({ taskId: "t-b", title: "前置乙", step: "settled" })] }) });
  await waitUntil(async () => (await page.locator(".prereq-wait").innerText()).replace(/\s+/g, "") === "在等「前置甲」·正在解和「前置乙」的冲突，解完审过会自动开工", "说清谁在解、解完会怎样");
  await page.getByRole("button", { name: "「前置甲」" }).click();
  assert.equal(await page.getByTestId("opened").innerText(), "t-a");
  await push({ prerequisites: view({ prerequisites: [link({ resolving: { with: [" main "], review: false } })] }) });
  await page.getByText("正在解和 main 的冲突，解完会自动开工").waitFor();

  const again = page.getByRole("button", { name: "再解一次", exact: true });
  await push({ prerequisites: view({ blocked: "「前置甲」和「前置乙」的改动合不到一起", conflict: { files: ["src/a.ts"], canRetry: false } }) });
  await page.getByText("开不了工：「前置甲」和「前置乙」的改动合不到一起").click();
  await page.getByText("src/a.ts", { exact: true }).waitFor();
  assert.equal(await again.count(), 0, "没有能去解的：不给键");
  await push({ prerequisites: view({ blocked: "合不到一起；让「前置乙」解过一次，没解掉", conflict: { files: ["src/a.ts"], canRetry: true } }) });
  posts.length = 0;
  await again.click();
  await waitUntil(() => posts.length === 1, "再解一次");
  assert.deepEqual(posts, ["POST /api/tasks/t-1/prerequisites/resolve-conflict"]);
  assert.deepEqual(errors, []);
  console.log("conflict line: target-branch conflict states, single click in flight, refusal copy, read-only; prerequisite resolving and retry ok");
} finally {
  await browser?.close();
  await web.close();
}
