import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { runServerFixture } from "./run-server-fixture.mjs";

// ── 样式：每一处字号都跟着用户选的走 ─────────────────────────────────────
// 漏一处的样子是「别的字都大了，就它没动」。画在固定大小格子里的字本来就不该动，单列在这里。
const FIXED_BOX = /\.workspace-project-avatar|\.insp-counted-icon/u;
const src = fileURLToPath(new URL("../src", import.meta.url));
const stuck = [];
for (const name of readdirSync(src, { recursive: true })) {
  if (!name.endsWith(".css")) continue;
  const css = readFileSync(join(src, name), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
  for (const [, selector, body] of css.matchAll(/([^{}]*)\{([^{}]*)\}/gu)) {
    if (FIXED_BOX.test(selector)) continue;
    for (const [declaration, value] of body.matchAll(/(?:^|[;\s])font(?:-size)?:([^;]*)/gu)) {
      if (/\d(?:px|rem)/u.test(value) && !/var\(--(?:font-scale|t-\w+|plate-size)/u.test(value)) {
        stuck.push(`${relative(src, join(src, name))}: ${selector.trim()} {${declaration.trim()}}`);
      }
    }
  }
}
assert.deepEqual(stuck, [], "这些字号写死了，不跟着「设置 → 默认规则 → 外观 → 字号」变");

// ── 页面：选完当场变、刷新还在、第一帧就对 ───────────────────────────────
await runServerFixture("workspace-browser-fixture", async (page, fixtureUrl) => {
  const settingsUrl = `${fixtureUrl}&view=settings&settings=defaults`;
  const look = () => page.evaluate(() => {
    const body = getComputedStyle(document.body);
    const probe = document.body.appendChild(document.createElement("code"));
    const code = getComputedStyle(probe).fontFamily;
    probe.remove();
    return { size: body.fontSize, ui: body.fontFamily.split(",")[0], code: code.split(",")[0], features: body.fontFeatureSettings };
  });
  const saved = () => page.waitForResponse(response => response.url().endsWith("/api/settings")
    && response.request().method() === "PATCH" && response.ok());
  const pickFont = async (label, name) => {
    await page.getByRole("button", { name: label, exact: true }).click();
    await page.getByRole("textbox", { name: `${label} · 筛选` }).fill(name);
    const done = saved();
    await page.keyboard.press("Enter");
    await done;
  };

  await page.goto(settingsUrl);
  const size = page.getByRole("group", { name: "字号", exact: true });
  await size.waitFor();
  const factory = await look();
  assert.equal(factory.size, "13px");
  assert.match(factory.ui, /Inter Variable/u);

  for (const expected of ["14px", "15px"]) {
    const done = saved();
    await size.getByRole("button", { name: "字号增大" }).click();
    assert.equal((await look()).size, expected, "点下去当场变，不等保存回来");
    await done;
  }
  assert.equal(await size.locator("output").innerText(), "15");

  // 没装的字体也存得下（换台设备可能就有），这里照实说；从别处抄来的一整串只取头一款。
  await pickFont("界面字体", "'Navi No Such Font', sans-serif");
  await page.getByText("这台设备上没有「Navi No Such Font」").waitFor();
  await pickFont("代码字体", "monospace-probe");
  const chosen = await look();
  assert.match(chosen.ui, /Navi No Such Font/u);
  assert.match(chosen.code, /monospace-probe/u);
  assert.equal(chosen.features, "normal", "Inter 的字形变体不带到别的字体上");

  // 刷新：设置一直不回来，也已经照本机那份画好。
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/settings", async route => { await held; await route.fallback(); });
  await page.goto(fixtureUrl);
  await page.locator(".task-composer-panel.is-home").waitFor();
  assert.deepEqual(await look(), chosen);
  release();

  // 本机没有镜像（换了浏览器）：服务端那份到了就换上。
  await page.evaluate(() => localStorage.removeItem("navi.typography"));
  await page.goto(settingsUrl);
  await page.waitForFunction(() => getComputedStyle(document.body).fontSize === "15px");
  assert.deepEqual(await look(), chosen);

  // 退回默认：和从没改过一个样。
  await pickFont("界面字体", "默认");
  await pickFont("代码字体", "默认");
  for (let step = 0; step < 2; step += 1) {
    const done = saved();
    await size.getByRole("button", { name: "字号减小" }).click();
    await done;
  }
  assert.deepEqual(await look(), factory);

  // 存不下时退回服务端那一份，不停在一个没存成的字号上。
  await page.route("**/api/settings", route => route.request().method() === "PATCH"
    ? route.fulfill({ status: 500, json: { error: "没存成" } }) : route.continue());
  await size.getByRole("button", { name: "字号增大" }).click();
  await page.getByText("没存成").waitFor();
  assert.deepEqual(await look(), factory);
});
