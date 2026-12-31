// 顾问的浏览器那一半（AdviceBubble、AdviceDock、AdviceChoiceTable、AdviceRecord）。纯逻辑在 test-advice.mjs。
//
// 盯的是：
// ① 气泡：在看时写它刚说完的那一句；有结论时结论、替你定了什么、执行者拒绝和理由都在同一颗里；点开是左侧抽屉的全文；
//    没问成的写明原因，给「再请一次」；
// ② 要你拍板：选项只写会看到什么、会失去什么，标出推荐的理由，依据不在框里；写着是顾问说的，执行器水印不铺到它底下；「按推荐的来」一按就算；什么都没选时
//    回车发的是普通消息、不替你选；选一项可以补一句；「自己写」答的是那道提问；没交成时选的和写的都留着；
//    任务换了别的问题：旧题下写的只交给点名的那一次，没收下就留在框里说清楚，绝不答到新题上；没定就作废的写明为什么；
// ③ 推翻要写一句才按得动，后来那次没问成不影响它；手动请没成的错只在那条任务上；「请顾问看方向」在「更多」里，没设顾问时说清去哪儿设；
// ④ 手机宽度：选项竖着排、发送键不被挤出框外。
import assert from "node:assert/strict";
import { launchChrome, startWebServer } from "./dom-stage.mjs";
import { waitUntil } from "./wait-until.mjs";

const web = await startWebServer();
let browser;
try {
  browser = await launchChrome();
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const calls = [];
  let refuse = null;
  let advisor = { agentType: "codex", executorId: null, executorLabel: null, model: null, reasoningEffort: null, updatedAt: "" };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^\/api/, "");
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (request.method() === "POST" && /^\/tasks\//.test(path)) {
      calls.push({ path: path.replace(/^\/tasks\/[^/]+/, ""), body: JSON.parse(request.postData() ?? "{}") });
      if (refuse) return json(refuse, 409);
      const state = { stateVersion: 2, reviews: [], discussions: [], executions: [], advices: [] };
      return json({ ...state, state, adviceId: "a1", repairError: null });
    }
    if (path === "/review-advisor") return json({ advisor });
    if (path === "/agents") return json([{ id: "c", name: "claude@local", type: "claude", isDefault: true }]);
    if (/\/file-(search|dir)$/.test(path)) return json({ hits: [], more: false });
    return json([]);
  });
  const show = async (stage) => {
    calls.length = 0;
    await page.goto(`${web.origin}/scripts/fixtures/advice.html?stage=${stage}`);
    await page.locator(".task-reply-actions").waitFor();
  };
  const bubble = page.locator(".advice-bubble");
  const box = page.locator(".task-reply-actions").locator("xpath=..").getByRole("textbox");
  const press = (name) => page.getByRole("button", { name, exact: true }).click();
  const called = (count, message) => waitUntil(() => calls.length === count, message);

  // ① 气泡
  await show("live");
  assert.match(await bubble.innerText(), /先看列表和详情各读哪一份清单/, "在看的时候写它刚说完的那一句");
  assert.ok(!(await bubble.innerText()).includes("接着去看"), "没说完的半句不往外冒");
  assert.equal(await bubble.count(), 1, "进行中也只有这一颗");
  // 快照各自到的：顾问在看的那一段，冲突那一行先收起来；看完还冲突着就回来。
  const conflict = page.getByText("和 main 有冲突", { exact: true });
  await page.evaluate(() => window.__task({ status: "done", mergeConflict: { targetBranch: "main", conflictFiles: ["src/a.ts"], handoff: null } }));
  await page.waitForTimeout(200);
  assert.equal(await conflict.count(), 0, "顾问还在看：不催用户解冲突");
  await page.evaluate(() => window.__patchAdvice({ status: "failed", endedNote: "codex 起不来", finishedAt: "2026-12-20T10:06:00.000Z" }));
  await conflict.waitFor();
  await show("rejected");
  const text = await bubble.innerText();
  for (const part of ["没修全", "漏了一处一样的地方", "已替你定", "把漏的地方一起补上", "执行者拒绝", "详情只收交付的文件"]) assert.ok(text.includes(part), `气泡里有「${part}」`);
  assert.ok(!text.includes("两份清单"), "依据不在气泡里");
  await bubble.locator(".review-verdict-text").click();
  await page.getByText("列表和详情读的是两份清单").waitFor();
  await show("failed");
  assert.match(await bubble.innerText(), /顾问\s*没有给出判断[\s\S]*codex 起不来/, "没问成的写明原因");
  await page.getByRole("button", { name: /再请一次/ }).click();
  await page.getByText("请顾问看看方向对不对").waitFor();
  assert.equal(await page.locator(".advice-dock .advice-mark").count(), 0, "你去请它的那一句不是顾问说的");
  assert.equal(await box.inputValue(), "只看乱码，不要重做布局", "上次写的话先填上，能改");
  await box.fill("");
  await press("请顾问看");
  await called(1, "再请交出去");
  assert.deepEqual(calls[0], { path: "/free-workflow/advice", body: { note: null } }, "清空了就不带");
  await show("failed");
  await page.locator(".task-reply-more").click();
  await page.getByTestId("ask-advisor").click();
  assert.equal(await box.inputValue(), "只看乱码，不要重做布局", "从「更多」进来也一样");

  // 选了到此为止：答复按答的那一刻排，之后的事在它下面；它已经在会话里了，气泡不再写一遍「你定了」。
  // 正文里有那句（written）和只在问答历史里的老记录，画出来一样。
  const answer = page.locator(".task-question-record");
  for (const stage of ["halted&written", "halted"]) {
    await show(stage);
    await answer.waitFor();
    assert.equal(await answer.count(), 1, stage);
    const tops = [];
    for (const spot of [bubble, answer, page.getByText("再帮我看看配色")]) tops.push((await spot.boundingBox()).y);
    assert.deepEqual([...tops].sort((a, b) => a - b), tops, `顾问 → 你的答复 → 后来的事：${stage}`);
    assert.equal((await page.locator("body").innerText()).split("只放成品，到此为止").length, 2, `同一句不写两遍：${stage}`);
  }
  await show("halted&unread");
  await bubble.waitFor();
  assert.match(await bubble.innerText(), /你定了\s*只放成品/, "那句答复没画出来时，写在气泡里");
  assert.equal(await answer.count(), 0);

  // ② 要你拍板
  await show("asking");
  const dock = page.locator(".advice-dock");
  const dockText = await dock.innerText();
  for (const part of ["草稿要不要也出现在成品面板里", "你会看到", "你会失去", "面板里只有交付的文件", "成品要多找一眼", "你说过要看的是成品"]) assert.ok(dockText.includes(part), `选项里有「${part}」`);
  assert.ok(!dockText.includes("两份清单"), "技术依据默认不出现");
  assert.equal(await dock.locator(".advice-mark").innerText(), "顾问", "写着是顾问说的");
  assert.equal(await bubble.locator(".advice-mark").innerText(), "顾问");
  // 选项进场时往下偏几像素，停稳了再量。
  await dock.evaluate((el) => Promise.allSettled(el.getAnimations().map((item) => item.finished)));
  const dockBox = await dock.boundingBox();
  const plateBox = await page.locator(".agent-plate").boundingBox();
  assert.ok(plateBox.y >= dockBox.y + dockBox.height - 1, "执行器水印只在打字的那一块，不铺到选项底下");
  await box.fill("先等等");
  await box.press("Enter");
  await waitUntil(() => page.evaluate(() => window.__sent?.length === 1), "没选时回车发普通消息");
  assert.equal(calls.length, 0, "回车不替你选");
  await press("看依据");
  await page.getByText("列表和详情读的是两份清单").waitFor();

  await show("asking");
  await press("按推荐的来");
  await called(1, "按推荐的来：一按就算");
  assert.deepEqual(calls[0], { path: "/free-workflow/advice/a1/choose", body: { choice: 1, note: null } });

  await show("asking");
  await page.getByRole("button", { name: /草稿也放/ }).click();
  assert.equal(await page.locator(".fixture-act").count(), 0, "选了一项时底栏收起别的动作");
  await box.fill("草稿排在后面");
  refuse = { error: "任务刚被别的操作占着，稍后再试" };
  await press("就选这个");
  await dock.getByRole("alert").waitFor();
  assert.match(await dock.getByRole("alert").innerText(), /稍后再试/, "没交成写明原因");
  assert.equal(await box.inputValue(), "草稿排在后面", "写的字留着");
  refuse = null;
  await press("就选这个");
  await called(2, "再按一次交出去");
  assert.deepEqual(calls[1].body, { choice: 2, note: "草稿排在后面" });

  await show("asking");
  await press("自己写");
  assert.equal(await page.getByRole("button", { name: "按我说的来" }).isEnabled(), false, "没写字按不动");
  await box.fill("草稿收进一个折叠里");
  await press("按我说的来");
  await called(1, "自己写的那句送出去");
  assert.deepEqual(calls[0], { path: "/free-workflow/advice/a1/choose", body: { choice: null, note: "草稿收进一个折叠里" } }, "答的是点名的这一次");

  // 任务先换了问题、审查状态还没到：发出去的仍然只认旧的那一次，服务端不收；字留着，说清没发出去。
  await show("asking");
  await press("自己写");
  await box.fill("我只想看成品");
  await page.evaluate(() => window.__task({ question: "是否删除所有草稿？", questionOptions: ["删除", "保留"] }));
  refuse = { error: "这道题已经不在等你选了，刷新后再看", stale: true };
  await press("按我说的来");
  await dock.getByRole("alert").waitFor();
  assert.deepEqual(calls.map((call) => call.path), ["/free-workflow/advice/a1/choose"], "没有一句答到新题上");
  assert.equal(await box.inputValue(), "我只想看成品");
  refuse = null;
  await page.evaluate(() => window.__patchAdvice({ status: "superseded", endedNote: "还没有定，任务又提了一个新问题" }));
  await dock.getByText("这道题已经不等你定了，你写的没有发出去").waitFor();
  assert.equal(await box.inputValue(), "我只想看成品", "作废以后写的字还在");
  await press("丢掉");
  await page.getByText("是否删除所有草稿？").first().waitFor();
  assert.equal(calls.length, 1);
  await show("void");
  assert.match(await bubble.innerText(), /已作废[\s\S]*任务又提了一个新问题/, "没定就作废的写明为什么");

  // ③ 推翻、请它看方向
  await show("rejected");
  await bubble.getByRole("button", { name: "推翻" }).click();
  const overturn = page.locator(".task-reply-actions").getByRole("button", { name: "推翻", exact: true });
  assert.equal(await overturn.isEnabled(), false, "没写要怎么做按不动");
  await box.fill("只改列表");
  await overturn.click();
  await called(1, "推翻交出去");
  assert.deepEqual(calls[0], { path: "/free-workflow/advice/a1/overturn", body: { note: "只改列表" } });

  // 后来又请了一次、没问成：原来定的照样能推翻，正写着的也不会被收走。
  await show("rejected");
  await bubble.getByRole("button", { name: "推翻" }).click();
  await box.fill("只改列表");
  await page.evaluate(() => window.__advices([{}, { id: "a2", sessionId: "s3", trigger: "manual", status: "failed", conclusion: null, submission: null, decidedBy: null, endedNote: "起不来", createdAt: "2026-12-20T10:09:00.000Z" }]));
  await page.getByText("起不来").waitFor();
  assert.equal(await bubble.getByRole("button", { name: "推翻" }).count(), 1);
  assert.equal(await box.inputValue(), "只改列表");

  // 手动请没成的那句错只在这条任务上。
  await show("none");
  const ask = async () => { await page.locator(".task-reply-more").click(); await page.getByTestId("ask-advisor").click(); };
  await ask();
  refuse = { error: "这条任务上正有别的操作在进行" };
  await press("请顾问看");
  await dock.getByRole("alert").waitFor();
  refuse = null;
  await page.evaluate(() => window.__task({ id: "t-other" }));
  await ask();
  await page.getByText("请顾问看看方向对不对").waitFor();
  assert.equal(await dock.getByRole("alert").count(), 0, "别的任务上看不到");

  await show("none");
  assert.equal(await page.getByText("请顾问看方向").count(), 0, "入口不常驻");
  await page.locator(".task-reply-more").click();
  await page.getByTestId("ask-advisor").click();
  await box.fill("首屏太乱");
  await press("请顾问看");
  await called(1, "手动请交出去");
  assert.deepEqual(calls[0], { path: "/free-workflow/advice", body: { note: "首屏太乱" } });
  advisor = null;
  await show("none");
  await page.locator(".task-reply-more").click();
  await page.getByTestId("ask-advisor").click();
  await page.getByText("还没有设顾问").first().waitFor();
  await page.getByRole("button", { name: "去设置" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "请顾问看", exact: true }).isEnabled(), false);

  // ④ 手机宽度
  await page.setViewportSize({ width: 390, height: 844 });
  await show("asking");
  const first = await dock.getByText("面板里只有交付的文件").boundingBox();
  const loses = await dock.getByText("草稿要去文件里找").boundingBox();
  assert.ok(loses.y > first.y + 8, "会看到、会失去竖着排");
  await page.getByRole("button", { name: /草稿也放/ }).click();
  const send = await page.getByRole("button", { name: "就选这个", exact: true }).boundingBox();
  const card = await page.locator(".task-reply-actions").boundingBox();
  assert.ok(send.x + send.width <= card.x + card.width + 1, "发送键在框里");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "整页不横着滚");
  assert.deepEqual(errors, []);
  console.log("advice dom ok");
} finally {
  await browser?.close();
  await web.close();
}
