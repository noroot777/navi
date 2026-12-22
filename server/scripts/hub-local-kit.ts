// test:hub-local、test:hub-local-gate 共用：起一份真的本机 Navi（work 装配、缺省带桌面版默认的 NAVI_LOCAL_ONLY——要测转多人
// 的传 localOnly: false、临时数据根、随机端口），给它一份夹具前端（NAVI_TEST_WEB_ROOT），以及在本机设置 → Hub 里绑定 / 等状态的几个小动作。
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { webBuildManifest } from "@navi/shared/web-build";
import { WEB_BUILD_MANIFEST_FILE, type WebBuildManifest } from "@navi/shared/web-identity";
import { freePort, http, makeDist, scratch, sleep, type Reply } from "./hub-test-kit.js";

const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href;
const serverRoot = fileURLToPath(new URL("..", import.meta.url));

/** 一份本机前端：`<root>/dist` + `<root>/build-manifest.json`。再调一次就是「重新构建、不重启」。 */
export function writeWebRoot(root: string, version: string, marker: string): WebBuildManifest {
  mkdirSync(root, { recursive: true });
  const dist = join(root, "dist");
  rmSync(dist, { recursive: true, force: true });
  // makeDist 写在 scratch/dists 下，挪进这份根里。
  renameSync(makeDist(`${marker}-${Date.now()}`, marker), dist);
  const manifest = webBuildManifest(dist, { version, commit: null });
  writeFileSync(join(root, WEB_BUILD_MANIFEST_FILE), JSON.stringify(manifest));
  return manifest;
}

export type LocalNavi = {
  port: number;
  base: string;
  log: () => string;
  call: (method: string, path: string, body?: unknown) => Promise<Reply>;
  hubHealth: () => Promise<any>;
  waitHub: (predicate: (hub: any) => boolean, label: string, timeoutMs?: number) => Promise<any>;
  pause: () => void;
  resume: () => void;
  stop: () => Promise<void>;
};

const running = new Set<ChildProcess>();
process.on("exit", () => { for (const child of running) child.kill("SIGKILL"); });

export async function startLocalNavi(label: string, webRoot: string, { localOnly = true, env = {} }: { localOnly?: boolean; env?: Record<string, string> } = {}): Promise<LocalNavi> {
  const data = join(scratch, `${label}-data`);
  const home = join(scratch, `${label}-home`);
  mkdirSync(data, { recursive: true });
  mkdirSync(home, { recursive: true });
  const port = await freePort();
  const output: string[] = [];
  const child = spawn(process.execPath, ["--import", tsx, "src/index.ts"], {
    cwd: serverRoot,
    env: {
      HOME: home, PATH: "/usr/bin:/bin", PORT: String(port), ...(localOnly ? { NAVI_LOCAL_ONLY: "1" } : {}), NAVI_DATA_DIR: data, NAVI_DB: join(data, "navi.db"),
      NAVI_TEST_NO_MODEL_PROBE: "1", NAVI_TEST_WEB_ROOT: webRoot, ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(child);
  child.stdout!.on("data", (d) => output.push(String(d)));
  child.stderr!.on("data", (d) => output.push(String(d)));
  const started = Date.now();
  while (!/server on/.test(output.join(""))) {
    assert.ok(child.exitCode === null, `[${label}] 本机 Navi 没起来：\n${output.join("")}`);
    assert.ok(Date.now() - started < 90_000, `[${label}] 等本机 Navi 超时：\n${output.join("")}`);
    await sleep(100);
  }
  const call = (method: string, path: string, body?: unknown) => http(port, method, path, body === undefined ? {} : { body });
  const hubHealth = async () => (await call("GET", "/api/health")).json().instance?.hub ?? null;
  return {
    port, base: `http://127.0.0.1:${port}`, log: () => output.join(""), call, hubHealth,
    async waitHub(predicate, label2, timeoutMs = 20_000) {
      const begin = Date.now();
      let last: any = null;
      for (;;) {
        last = await hubHealth();
        if (predicate(last)) return last;
        assert.ok(Date.now() - begin < timeoutMs, `[${label}] ${timeoutMs}ms 内没等到${label2}：${JSON.stringify(last)}`);
        await sleep(100);
      }
    },
    pause: () => child.kill("SIGSTOP"),
    resume: () => child.kill("SIGCONT"),
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform !== "win32") child.kill("SIGCONT"); // 停着（pause）的收不到 SIGTERM；Windows 没有这个信号
        child.kill("SIGTERM");
        await new Promise((resolve) => child.once("exit", resolve));
      }
      running.delete(child);
    },
  };
}

/** 在本机设置里走一遍绑定：预览 → 确认告知 → 绑定。回绑定后的连接视图。 */
export async function bindLocal(local: LocalNavi, hubUrl: string, code: string): Promise<any> {
  const preview = await local.call("POST", "/api/hub/connection/preview", { hubUrl, code });
  assert.equal(preview.status, 200, preview.text);
  const bound = await local.call("POST", "/api/hub/connection", { hubUrl, code, acknowledged: true });
  assert.equal(bound.status, 200, bound.text);
  return bound.json();
}
