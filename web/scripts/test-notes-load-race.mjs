import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";
import { settlePage, waitUntil } from "./wait-until.mjs";

// 按 N 打开随手记，光标当场就在正文里，可列表还在路上。读列表的回包曾经无条件把草稿重置
// 成空白 —— 刚写下的字在「读取中…」结束那一刻消失（审查第 1 轮发现 1）。这条钉住回包只能
// **补全**、不能回滚：
// ① 读取期间写下的字，回包落地后原样还在，列表也照样补出来；
// ② 读取期间自动保存已经建出来的那条，不许被迟到的列表（建之前的快照）冲掉 —— 冲掉了它在
//    rows 里就「不在了」，之后再怎么改都存不动；
// ③ 读取期间删掉的那条，不许被迟到的列表（建之后、删之前的快照）放回来（审查第 2 轮发现 1）。
// ④ 新建的 POST 已在服务端落地、回包还在路上时，列表读取先把这条带回来；随后新建回包到达，
//    不许把同一条再插一次 —— 两行同 id，勾一行等于勾两行，转任务时正文拼两遍（审查第 3 轮
//    发现 1）。
// 前三条是同一件事：读取在途期间本地建、改、删过的行，一律以本地为准；第四条是 rows 的不变量
// 「一个 id 只有一行」，由写入口统一执行。
const AUTOSAVE_MS = 800;

const web = await startWebServer();

const note = (id, body, updatedAt) => ({
  id,
  projectId: "p1",
  body,
  attachments: [],
  taskLinks: [],
  createdAt: 1756000000000,
  updatedAt,
});

let browser;
try {
  browser = await launchChrome();

  // 起一页：GET /api/notes 扣在路上，直到 release() 才回；回的是**发起那一刻**的快照，
  // 或者 release(rows) 显式给的那一份（模拟服务端在别的写之后才处理这次读、回包却来得更晚）。
  const open = async ({ holdPost = false } = {}) => {
    const page = await browser.newPage({ viewport: { width: 1180, height: 860 } });
    const rows = new Map([["note-a", note("note-a", "已有的一条", 1756000002000)]]);
    const writes = [];
    const gate = Promise.withResolvers();
    const postGate = Promise.withResolvers();
    await page.route("**/api/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const reply = (body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) }).catch(() => {});
      if (path === "/api/notes" && request.method() === "GET") {
        const snapshot = [...rows.values()];
        await reply((await gate.promise) ?? snapshot);
        return;
      }
      if (path === "/api/notes" && request.method() === "POST") {
        const body = JSON.parse(request.postData() ?? "{}");
        const created = note(`note-${writes.length + 1}-new`, body.body, 1756000009000 + writes.length);
        writes.push({ method: "POST", body: body.body });
        rows.set(created.id, created);
        if (holdPost) await postGate.promise;
        await reply(created);
        return;
      }
      const single = /^\/api\/notes\/([^/]+)$/.exec(path);
      if (single && request.method() === "PATCH") {
        const body = JSON.parse(request.postData() ?? "{}");
        writes.push({ method: "PATCH", id: single[1], body: body.body });
        const saved = { ...rows.get(single[1]), ...body, updatedAt: 1756000019000 + writes.length };
        rows.set(single[1], saved);
        await reply(saved);
        return;
      }
      if (single && request.method() === "DELETE") {
        writes.push({ method: "DELETE", id: single[1] });
        rows.delete(single[1]);
        await reply({ deleted: true });
        return;
      }
      await reply([]);
    });
    await page.goto(`${web.origin}/scripts/fixtures/notes-panel.html?note=__new__`);
    const editor = page.locator(".note-editor textarea");
    await editor.waitFor();
    await page.getByText("读取中…").waitFor();
    return { page, editor, rows, writes, release: (snapshot) => gate.resolve(snapshot), releasePost: () => postGate.resolve() };
  };

  // ① 写完立刻放回包：自动保存还没到点，草稿只活在页面里。
  {
    const { page, editor, writes, release } = await open();
    const TYPED = "读取期间写下的想法";
    await editor.pressSequentially(TYPED);
    release();
    await page.getByText("读取中…").waitFor({ state: "detached" });
    await settlePage(page);
    assert.equal(await editor.inputValue(), TYPED, "列表回包落地后，读取期间写下的字必须原样还在");
    await page.locator(".note-row", { hasText: "已有的一条" }).waitFor();
    await waitUntil(() => writes.length > 0, "那段字随后照常自动保存");
    assert.deepEqual(writes, [{ method: "POST", body: TYPED }]);
    await page.close();
  }

  // ② 回包扣到自动保存建完那条之后：列表是建之前的快照，里面没有它。
  {
    const { page, editor, rows, writes, release } = await open();
    const TYPED = "先存上的那条";
    await editor.pressSequentially(TYPED);
    await waitUntil(() => writes.length === 1, { message: "读取期间自动保存先建出这一条", timeout: AUTOSAVE_MS * 10 });
    const createdId = [...rows.keys()].find((id) => id !== "note-a");
    await page.locator(".note-row.is-selected", { hasText: TYPED }).waitFor();
    release();
    await page.getByText("读取中…").waitFor({ state: "detached" });
    await settlePage(page);
    const titles = await page.locator(".note-row").allInnerTexts();
    assert.equal(titles.filter((text) => text.includes(TYPED)).length, 1, `刚建出来的那条不许被迟到的列表冲掉：${JSON.stringify(titles)}`);
    assert.equal(titles.filter((text) => text.includes("已有的一条")).length, 1, `已有的那条要补出来：${JSON.stringify(titles)}`);
    assert.equal(await editor.inputValue(), TYPED, "草稿仍是刚写的那条");

    // 接着写，得照常存到同一条上 —— 它要是从 rows 里掉了，这一下就再也存不动。
    await editor.pressSequentially("，又补了一句");
    await waitUntil(() => writes.length === 2, { message: "接着写的内容存到刚建的那条上", timeout: AUTOSAVE_MS * 10 });
    assert.deepEqual(writes[1], { method: "PATCH", id: createdId, body: `${TYPED}，又补了一句` });
    await page.close();
  }

  // ③ 读取期间建出一条、又删掉它；读的回包是删之前那一刻的快照，里面还有它。
  {
    const { page, editor, rows, writes, release } = await open();
    const TYPED = "建了又删的那条";
    await editor.pressSequentially(TYPED);
    await waitUntil(() => writes.length === 1, { message: "读取期间自动保存先建出这一条", timeout: AUTOSAVE_MS * 10 });
    await page.locator(".note-row.is-selected", { hasText: TYPED }).waitFor();
    const beforeDelete = [...rows.values()];
    await page.locator(".notes-footer-actions button", { hasText: "删除" }).click();
    const dialog = page.locator(".task-confirm-dialog");
    await dialog.waitFor();
    await dialog.locator("footer button.is-danger").click();
    await page.getByText("提示：随手记已删除").waitFor();
    assert.equal(writes.at(-1).method, "DELETE");
    release(beforeDelete);
    await page.getByText("读取中…").waitFor({ state: "detached" });
    await settlePage(page);
    const titles = await page.locator(".note-row").allInnerTexts();
    assert.equal(titles.filter((text) => text.includes(TYPED)).length, 0, `删掉的那条不许被迟到的列表放回来：${JSON.stringify(titles)}`);
    assert.equal(titles.filter((text) => text.includes("已有的一条")).length, 1, `已有的那条要补出来：${JSON.stringify(titles)}`);
    await page.close();
  }

  // ④ POST 已落地、回包扣着；列表先回（里面已有这条），然后才放 POST 回包。
  {
    const { page, editor, rows, writes, release, releasePost } = await open({ holdPost: true });
    const TYPED = "只该有一行的那条";
    await editor.pressSequentially(TYPED);
    await waitUntil(() => writes.length === 1, { message: "自动保存的 POST 到达服务端", timeout: AUTOSAVE_MS * 10 });
    release([...rows.values()]);
    await page.getByText("读取中…").waitFor({ state: "detached" });
    await page.locator(".note-row", { hasText: TYPED }).first().waitFor();
    releasePost();
    await page.locator(".note-row.is-selected", { hasText: TYPED }).waitFor();
    await settlePage(page);
    const titles = await page.locator(".note-row").allInnerTexts();
    assert.equal(titles.filter((text) => text.includes(TYPED)).length, 1, `同一条只许有一行：${JSON.stringify(titles)}`);
    assert.equal(titles.length, 2, `服务端两条，界面也该两条：${JSON.stringify(titles)}`);
    await page.close();
  }

  console.log("notes panel load-race test passed");
} finally {
  await browser?.close();
  await web.close();
}
