// 手机网页上晚到的旧响应和回执（lib/readSlot.ts、rows.ts、freshness.ts）。跑：npm run build:mobile && npm --prefix mobile run test:task-reads-ui
// 真页面、真轮询：每样东西先扣住一趟读取，等更新的已经画出来（或者刚办成一件事）再放它回来，画面不许倒退。
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { chromeLaunchOptions } from "../../web/scripts/chrome-path.mjs";
import { startQuestionCardStage } from "./question-card-stage.mjs";

const stage = await startQuestionCardStage();
const at = new Date().toISOString();
const id = "pile";
const task = stage.tasks.find((one) => one.id === id);
Object.assign(task, { status: "running", title: "晚到的旧响应", workflowMode: "legacy" });
const review = (conclusion) => ({ rounds: [{ round: 1, where: "inline", reviewTaskId: null, reviewTaskStatus: "done", conclusion, reportMarkdown: "", screenshots: [] }] });
const message = (n) => ({ id: `m${n}`, taskId: id, text: `排着的 ${n}`, mode: "queued", sendAt: at, attachments: [], createdAt: at });
const api = {
  [`/tasks/${id}/review`]: review("verified"),
  [`/tasks/${id}/scheduled-messages`]: [message(1), message(2)],
  [`/tasks/${id}/sessions`]: [{ id: "s", taskId: id, role: "single", agentType: "codex", executor: "codex", startedAt: at, endedAt: null }],
  "/sessions/s/output": "旧的那段话",
  "/groups": [],
  "/projects": [{ id: "question-ui", name: "晚到验证", repoPath: "/tmp/x", createdAt: at, useWorktreeDefault: false, health: { exists: true, isRepo: false } }],
};
const failing = new Set();
const asked = [];
/** 这条路径的下一趟先扣着：答案在收到那一刻就定了。 */
const holds = new Map();
const hold = (path) => {
  const held = {};
  held.arrived = new Promise((resolve) => { held.arrive = resolve; });
  held.gate = new Promise((resolve) => { held.release = resolve; });
  holds.set(path, held);
  return held;
};
let browser;
try {
  browser = await chromium.launch(await chromeLaunchOptions());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/**", async (route) => {
    const request = route.request(), method = request.method();
    const path = new URL(request.url()).pathname.replace("/api", "");
    const line = method === "GET" ? path : `${method} ${path}`;
    if (method !== "GET") asked.push([line, request.postDataJSON()]);
    let body = api[line] ?? (line === `/tasks/${id}` ? { ...task } : undefined);
    const status = failing.has(line) ? 500 : 200;
    if (method === "DELETE") body = { ok: true };
    if (status === 500) body = { error: "受控失败" };
    const held = holds.get(line);
    if (held) {
      holds.delete(line);
      held.arrive();
      await held.gate;
    }
    if (body === undefined) return route.continue();
    await route.fulfill(typeof body === "string" ? { status, contentType: "text/plain", body } : { status, json: body }).catch(() => {});
  });
  /** 放回来，等它真的到了页面再看。 */
  const settle = async (held, path) => {
    const back = page.waitForResponse((response) => new URL(response.url()).pathname === `/api${path}`);
    held.release();
    await (await back).finished();
    await page.waitForTimeout(300);
  };
  const seen = (text) => page.getByText(text, { exact: true });

  // 打开时那几趟全扣着，服务端随后都变了。
  const paths = [`/tasks/${id}/review`, "/sessions/s/output", `/tasks/${id}`];
  const [oldReview, oldTalk, oldTask] = paths.map(hold);
  task.title = "旧标题";
  await page.goto(`${stage.origin}/mobile/app/task/${id}`);
  await Promise.all([oldReview.arrived, oldTalk.arrived, oldTask.arrived]);
  api[paths[0]] = review("verify_failed");
  api[paths[1]] = "新的那段话";
  task.title = "新标题";
  await seen("新标题").waitFor();
  await settle(oldTask, paths[2]);
  assert.equal(await seen("旧标题").count(), 0, "任务详情晚到，盖不掉列表已经读到的");
  await seen("新的那段话").waitFor();
  await settle(oldTalk, paths[1]);
  assert.equal(await seen("旧的那段话").count(), 0, "会话晚到");
  assert.equal(await seen("新的那段话").count(), 1);
  await seen("未通过").waitFor();
  await settle(oldReview, paths[0]);
  assert.equal(await seen("已通过").count(), 0, "审查晚到：未通过不会变回已通过");
  assert.equal(await seen("未通过").count(), 1);

  // 撤回一条，在途的旧列表不把它画回来；之后读不到，剩下那条还在。
  const pending = `/tasks/${id}/scheduled-messages`;
  const oldPending = hold(pending);
  await oldPending.arrived;
  api[pending] = [message(2)];
  await page.getByRole("button", { name: "撤回这条待发送消息，内容放回输入框" }).first().click();
  const pile = page.getByTestId("reply-pile");
  await pile.getByText("排着的 1", { exact: true }).waitFor({ state: "detached" });
  await settle(oldPending, pending);
  assert.equal(await pile.getByText("排着的 1", { exact: true }).count(), 0, "撤回了的不回来");
  assert.equal(await page.getByLabel("回复这个任务").inputValue(), "排着的 1");
  failing.add(pending);
  await page.waitForResponse((response) => response.url().endsWith(pending) && response.status() === 500);
  await page.waitForTimeout(300);
  assert.equal(await pile.getByText("排着的 2", { exact: true }).count(), 1, "没读到不等于没有");

  // 停着的任务发一句：在途的旧会话不把它抹掉，会话里记下以后也只有一句。
  task.status = "done";
  await page.goto(`${stage.origin}/mobile/app/task/${id}`);
  const reply = page.getByLabel("回复这个任务");
  await reply.fill("");
  await seen("新的那段话").waitFor();
  const oldTalkAgain = hold("/sessions/s/output");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await oldTalkAgain.arrived;
  api[`POST /tasks/${id}/reply`] = { started: true };
  await reply.fill("接着做");
  await page.getByRole("button", { name: "发送回复", exact: true }).click();
  await seen("接着做").waitFor();
  await settle(oldTalkAgain, "/sessions/s/output");
  assert.equal(await seen("接着做").count(), 1, "刚发的那句还在");
  api["/sessions/s/output"] = `新的那段话\n\x1e${JSON.stringify({ t: "user", seq: 1, text: "接着做", at })}\n\x1e${JSON.stringify({ t: "agent", seq: 2, at })}\n好的\n`;
  task.status = "running";
  await seen("好的").waitFor();
  assert.equal(await seen("接着做").count(), 1, "记下以后不画两遍");

  // 网慢时连着说两句：两句都摆着，记下一句收一句。
  task.status = "done";
  await page.goto(`${stage.origin}/mobile/app/task/${id}`);
  await seen("好的").waitFor();
  const answer = `POST /tasks/${id}/reply`;
  const slow = [];
  for (const text of ["第一条慢回复", "第二条慢回复"]) {
    slow.push(hold(answer));
    await reply.fill(text);
    await page.getByRole("button", { name: "发送回复", exact: true }).click();
    await slow.at(-1).arrived;
  }
  const both = async () => [await seen("第一条慢回复").count(), await seen("第二条慢回复").count()];
  assert.deepEqual(await both(), [1, 1], "后一句不把前一句顶掉");
  const keys = asked.filter(([line]) => line === answer).slice(-2).map(([, body]) => body.clientKey);
  assert.ok(keys[0] && keys[1] && keys[0] !== keys[1]);
  const talk = "/sessions/s/output", before = api[talk];
  const said = (text, clientKey) => `\x1e${JSON.stringify({ t: "user", text, at, clientKey })}\n`;
  const reread = async () => {
    const back = page.waitForResponse((response) => response.url().endsWith(talk));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await (await back).finished();
    await page.waitForTimeout(300);
  };
  api[talk] = before + said("第二条慢回复", keys[1]);
  await reread();
  assert.deepEqual(await both(), [1, 1], "后一句先记下：各认各的，不多画也不少画");
  api[talk] = before + said("第一条慢回复", keys[0]) + said("第二条慢回复", keys[1]);
  await reread();
  assert.deepEqual(await both(), [1, 1]);
  slow.forEach((held) => held.release());

  // 建分组慢：关了重开、写了别的名字，前一个建成了不把它清掉。
  await page.goto(`${stage.origin}/mobile/app/`);
  await page.getByRole("button", { name: `打开任务：${task.title}`, exact: true }).waitFor();
  await page.getByRole("button", { name: "新建任务", exact: true }).click();
  api["POST /groups"] = { id: "g1", projectId: stage.tasks[0].projectId, name: "甲组", mode: "parallel", paused: false, createdAt: at };
  const making = hold("POST /groups");
  const name = page.getByPlaceholder("新分组的名字");
  await page.getByText("不分组", { exact: true }).click();
  await name.fill("甲组");
  await page.getByRole("button", { name: "新建", exact: true }).click();
  await making.arrived;
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await name.waitFor({ state: "detached" });
  await page.getByText("不分组", { exact: true }).click();
  await name.fill("乙组");
  api["/groups"] = [api["POST /groups"]];
  await settle(making, "/groups");
  assert.equal(await name.inputValue(), "乙组");
  await page.getByText(/甲组/).first().waitFor();

  // 改分组：没回音之前写着等、不接第二下；电脑上读到的照常画。
  await page.goto(`${stage.origin}/mobile/app/groups`);
  const patch = "PATCH /groups/g1", run = "POST /groups/g1/run", pause = "POST /groups/g1/pause";
  const chip = (label) => page.getByRole("button", { name: `甲组的运行模式：${label}` });
  const picked = async () => {
    const on = [];
    for (const label of ["并行", "串行"]) {
      if (await chip(label).evaluate((node) => getComputedStyle(node).backgroundColor) !== "rgba(0, 0, 0, 0)") on.push(label);
    }
    return on;
  };
  const button = (label) => page.getByRole("button", { name: `${label}分组：甲组`, exact: true });
  const group = api["/groups"][0];
  const firstPatch = hold(patch);
  api[patch] = { ...group, mode: "serial", name: "回执里的" };
  await chip("串行").click();
  await firstPatch.arrived;
  await seen("保存中…").waitFor();
  assert.deepEqual(await picked(), ["并行"], "电脑确认了才变");
  assert.ok(await chip("串行").isDisabled() && await chip("并行").isDisabled(), "上一笔没回音，先锁着");

  // 运行没回音：不当成已经在跑；电脑上真跑起来了，暂停当场发得出去，它有回音之前也不当成已经停了。
  const member = { ...task, id: "in-group", title: "组里的", groupId: "g1", status: "paused", archived: false };
  api["/tasks"] = [task, member];
  api["/groups"] = [{ ...group, paused: true }];
  await button("继续").waitFor();
  const slowRun = hold(run);
  await button("继续").click();
  await slowRun.arrived;
  assert.ok(await button("正在启动…").isDisabled());
  member.status = "running";
  api["/groups"] = [group];
  const slowPause = hold(pause);
  await button("暂停").click();
  await slowPause.arrived;
  await button("正在暂停…").waitFor();
  assert.equal(await button("继续").count(), 0, "没有回音就不写成已经停了");
  member.status = "paused";
  api["/groups"] = [{ ...group, paused: true }];
  await settle(slowPause, "/groups/g1/pause");
  await button("正在暂停…").waitFor({ state: "detached" });
  await settle(slowRun, "/groups/g1/run");
  await button("继续").waitFor();
  assert.equal(await button("暂停").count(), 0, "运行的回音晚到，不改回在跑");
  api["/groups"] = [{ ...group, mode: "serial", paused: true }];
  await settle(firstPatch, "/groups/g1");
  await seen("保存中…").waitFor({ state: "detached" });
  assert.deepEqual(await picked(), ["串行"]);
  assert.equal(await page.getByText("回执里的").count(), 0, "回执里别的不拿来画");

  // 等不到回音：说一声、照电脑上的读一遍再放开，能再点。
  const lost = hold(patch);
  await chip("并行").click();
  await lost.arrived;
  await seen("保存中…").waitFor();
  await seen("保存中…").waitFor({ state: "detached" });
  assert.deepEqual(await picked(), ["串行"], "不知道办成没有，就照电脑上的");
  api["/groups"] = [group];
  api[patch] = group;
  await chip("并行").click();
  await seen("保存中…").waitFor({ state: "detached" });
  assert.deepEqual(await picked(), ["并行"]);
  lost.release();
  const lines = asked.map(([line]) => line).filter((line) => [patch, run, pause].includes(line));
  assert.deepEqual(lines, [patch, run, pause, patch, patch]);

  // 没改成：还是原来的。
  failing.add(patch);
  const refused = hold(patch);
  await chip("串行").click();
  await refused.arrived;
  await settle(refused, "/groups/g1");
  assert.deepEqual(await picked(), ["并行"]);

  // 任务建好了、定时没保存上：进那条任务说清楚，表单不留着让人再建一条。
  const made = { ...task, id: "timed", title: "每天看一眼", body: "每天看一眼", status: "backlog", archived: false };
  const plan = "PUT /tasks/timed/schedule";
  api["POST /tasks"] = api["/tasks/timed"] = made;
  api["/agents/detect"] = [{ type: "claude", available: true }];
  failing.add(plan);
  for (const [when, kind] of [["定时循环", "cron"], ["定时一次", "once"]]) {
    asked.length = 0;
    api["/tasks"] = [task];
    await page.goto(`${stage.origin}/mobile/app/`);
    await page.getByRole("button", { name: `打开任务：${task.title}`, exact: true }).waitFor();
    await page.getByRole("button", { name: "新建任务", exact: true }).click();
    const wanted = page.getByPlaceholder("要这个 agent 做什么…");
    assert.equal(await wanted.inputValue(), "", "上一条已经建成，表单不留着它");
    await wanted.fill("每天看一眼");
    await seen("立即执行").click();
    await seen(when).click();
    api["/tasks"] = [made, task];
    await page.getByRole("button", { name: "创建并定时", exact: true }).click();
    await seen("任务建好了，但没定上时间：受控失败").waitFor();
    assert.equal(new URL(page.url()).pathname, "/mobile/app/task/timed");
    assert.deepEqual(asked.map(([line, body]) => [line, body.kind]), [["POST /tasks", undefined], [plan, kind]]);
  }
  assert.deepEqual(errors, []);
  console.log("✓ 手机网页：审查、会话、任务详情、待发送的旧响应晚到都不倒退；撤回的不回来，没读到不当成没有；刚发的那句不丢也不重，连着发的各是各的；改分组没回音就写着等，运行没回音也停得下来；建分组晚到不清掉新写的名字；定时没保存上不重复建任务");
} finally {
  await browser?.close();
  await stage.close();
}
