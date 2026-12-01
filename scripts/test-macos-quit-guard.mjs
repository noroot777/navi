import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runTestProcess } from "./test-process.mjs";
import { withTestResources } from "./test-process-resources.mjs";

if (process.platform !== "darwin") {
  console.log("SKIP: macOS ⌘Q guard");
  process.exit(0);
}

const root = fileURLToPath(new URL("..", import.meta.url));
const mac = join(root, "desktop/macos");
const temporary = mkdtempSync(join(tmpdir(), "navi-quit-guard-"));
await withTestResources(async () => {
  // 菜单里的 ⌘Q 必须走 QuitGuard，而不是直接 NSApplication.terminate。
  const delegate = readFileSync(join(mac, "Sources/AppDelegate.swift"), "utf8");
  assert.match(delegate, /item\("退出 Navi", #selector\(QuitGuard\.quit\(_:\)\), "q"\)/);
  assert.match(delegate, /\.target = QuitGuard\.shared/);
  assert.doesNotMatch(delegate, /#selector\(NSApplication\.terminate\(_:\)\), "q"/);

  const executable = join(temporary, "quit-guard-tests");
  await runTestProcess("swiftc", ["-swift-version", "5", "-framework", "AppKit",
    join(mac, "Sources/QuitGuard.swift"), join(mac, "Tests/QuitGuard/main.swift"), "-o", executable,
  ], { cwd: root, timeout: 120000 });
  const result = await runTestProcess(executable, [], { cwd: root, timeout: 60000 });
  process.stdout.write(result.stdout);
}, [() => rmSync(temporary, { recursive: true, force: true })]);
