// 正文先说「文件都在 `docs` 下」、再写相对 `docs` 的路径：那几份也要点得开（components/mentionedDirs.ts）。
// 跑:npm -w web run test:file-link-target
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { launchChrome, viteCacheDir } from "./dom-stage.mjs";

const DESIGN = "design/icis/2026-12-23-颗粒薪酬-完整页面示意.html";
const PLAN = "plans/14-颗粒功能维护优化方案.md";
const DISK = {
  docs: "dir",
  [`docs/${DESIGN}`]: "file",
  [`docs/${PLAN}`]: "file",
  "docs/v2.beta": "dir",
  [`docs/v2.beta/${DESIGN}`]: "file",
  [`docs/v2.beta/${PLAN}`]: "file",
  "README.md": "file",
  "docs/README.md": "file",
};

const server = await createServer({
  root: fileURLToPath(new URL("..", import.meta.url)),
  cacheDir: viteCacheDir("mentioned-dirs"),
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0, strictPort: false },
  plugins: [{
    name: "fixture-files",
    configureServer(vite) {
      vite.middlewares.use("/api", (req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.url !== "/tasks/T1/file/locate") {
          res.statusCode = 404;
          res.end('{"error":"fixture"}');
          return;
        }
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
          const { paths } = JSON.parse(body);
          res.end(JSON.stringify({
            entries: Object.fromEntries(paths.map((path) => [path, DISK[path] ? { path, kind: DISK[path] } : null])),
          }));
        });
      });
    },
  }],
});

let browser;
try {
  await server.listen();
  browser = await launchChrome();
  const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/scripts/fixtures/mentioned-dirs.html`);

  const code = (message, text) => page.locator(`.${message} li code`, { hasText: text });
  for (const [message, dir] of [
    ["linked", "docs"],
    ["plain", "docs"],
    ["after", "docs"],
    ["crowded", "docs"],
    ["crowdedByLinks", "docs"],
    ["dotted", "docs/v2.beta"],
  ]) {
    for (const [text, path] of [[DESIGN, `${dir}/${DESIGN}`], [PLAN, `${dir}/${PLAN}`], ["README.md", "README.md"]]) {
      await page.locator(`.${message} li code[role=link]`, { hasText: text }).click();
      assert.equal(await page.locator("output").textContent(), path, `${message}：点 ${text}`);
    }
    assert.equal(await code(message, "没写出来").getAttribute("role"), null, `${message}：不存在的不许画成链接`);
  }
  assert.equal(await code("unrelated", DESIGN).getAttribute("role"), null, "别的消息里提到的目录不算数");
  assert.deepEqual(errors, []);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
} finally {
  await browser?.close();
  await server.close();
}
console.log("✓ mentioned dirs: 提到目录之后的相对路径点得开；根上有的认根上的；没有的、别的消息里的照旧是普通文字");
