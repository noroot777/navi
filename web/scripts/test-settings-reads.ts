// 共享设置层（src/lib/settingsSync.ts）的读取有效性：读回来的那份什么时候算数、追平什么时候算完。
// 跑：npm -w web run test:settings-reads
//
// 起因是工作回顾的整理档位（第 2 轮审查）：别的窗口刚切成暂停、这边也已经显示暂停，一条早就被撤回的旧读
// 晚到，把这边改回「开着」，之后再没有事件来纠正。钉住四条：
//   ① 调用方撤回了的读（卸载、断线、追平超时），响应晚到也不写回；
//   ② 更早发出的读晚到，不盖掉更晚发出、已经被采用的那一份；
//   ③ 追平（refreshSettings）跨了写被作废时不算完成：等写落地再读，读到的真被采用才兑现；
//   ④ 被更晚的读抢先采用时，追平也算完成（那份不比它旧），不白白再读。
// 不起浏览器：fetch 换成手动放行的桩，档位从 lib/retroMode.ts 读（settingsSync 推给它的就是对外显示的那一份）。
import assert from "node:assert/strict";
import { DEFAULT_APP_SETTINGS, type AppSettings } from "@navi/shared";

type Pending = { method: string; body: unknown; release: (settings: Partial<AppSettings>) => void; fail: (error: Error) => void };
const calls: Pending[] = [];
globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
  return await new Promise<Response>((resolve, reject) => {
    calls.push({
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      // 模拟「响应照样回来」的那一类实现：撤回之后应答仍然到达，看共享层自己挡不挡得住。
      release: (settings) => resolve(new Response(JSON.stringify({ ...DEFAULT_APP_SETTINGS, ...settings }), { status: 200 })),
      fail: reject,
    });
  });
}) as typeof fetch;

const { readSettings, refreshSettings, writeSettings } = await import("../src/lib/settingsSync.ts");
const { retroMode } = await import("../src/lib/retroMode.ts");

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function nextCall(method: string): Promise<Pending> {
  for (let i = 0; i < 50; i += 1) {
    const index = calls.findIndex((call) => call.method === method);
    if (index >= 0) return calls.splice(index, 1)[0]!;
    await tick();
  }
  throw new Error(`等不到 ${method} 请求`);
}
const settled = <T>(promise: Promise<T>) => {
  const state = { done: false, error: null as unknown };
  promise.then(() => { state.done = true; }, (error) => { state.done = true; state.error = error; });
  return state;
};

// 起点：读到一份 all。
const first = readSettings();
(await nextCall("GET")).release({ retroMode: "all" });
await first;
assert.equal(retroMode(), "all");

// ① 撤回的读晚到不写回。
const controller = new AbortController();
const cancelled = settled(refreshSettings(controller.signal));
const late = await nextCall("GET");
controller.abort();
const fresh = readSettings();
(await nextCall("GET")).release({ retroMode: "paused" });
await fresh;
assert.equal(retroMode(), "paused", "别处切成暂停，这边读到了");
late.release({ retroMode: "all" });
await tick();
await tick();
assert.equal(retroMode(), "paused", "撤回的旧读晚到，不许改回去");
assert.ok(cancelled.done && cancelled.error, "撤回的追平不算完成");

// ② 更早发出的读晚到，不盖更晚的。
const older = readSettings();
const olderCall = await nextCall("GET");
const newer = readSettings();
(await nextCall("GET")).release({ retroMode: "live" });
await newer;
assert.equal(retroMode(), "live");
olderCall.release({ retroMode: "paused" });
assert.equal((await older).retroMode, "live", "晚到的旧读交回的是已采用的那份");
assert.equal(retroMode(), "live", "旧读不盖新读");

// ③ 追平跨了写：不算完成，写落地后再读一次，真被采用才兑现。
const write = writeSettings({ skillRefreshSeconds: 7200 });
const patch = await nextCall("PATCH");
const refresh = settled(refreshSettings());
await tick();
assert.equal(calls.length, 0, "写还没落地，追平先不读（读了也会被作废）");
patch.release({ skillRefreshSeconds: 7200, retroMode: "paused" });
await write;
assert.equal(retroMode(), "live", "写的回执只算它自己写的字段，顺带捎回的档位不算");
(await nextCall("GET")).release({ skillRefreshSeconds: 7200, retroMode: "paused" });
for (let i = 0; i < 10 && !refresh.done; i += 1) await tick();
assert.ok(refresh.done && !refresh.error, "写落地后那次读被采用，追平完成");
assert.equal(retroMode(), "paused", "别处切的档位追上了");

// ③ 续：读到一半有写插进来，这次读被作废，追平接着等、接着读。
const crossing = settled(refreshSettings());
const crossed = await nextCall("GET");
const write2 = writeSettings({ skillRefreshSeconds: 3600 });
const patch2 = await nextCall("PATCH");
crossed.release({ retroMode: "all", skillRefreshSeconds: 7200 });
await tick();
await tick();
assert.equal(crossing.done, false, "跨写作废的读不算追平");
assert.equal(retroMode(), "paused", "作废的读不写回");
patch2.release({ skillRefreshSeconds: 3600, retroMode: "all" });
await write2;
(await nextCall("GET")).release({ skillRefreshSeconds: 3600, retroMode: "all" });
for (let i = 0; i < 10 && !crossing.done; i += 1) await tick();
assert.ok(crossing.done && !crossing.error);
assert.equal(retroMode(), "all");

// ④ 被更晚的读抢先采用：追平照样完成，不再多读。
const slow = settled(refreshSettings());
const slowCall = await nextCall("GET");
const quick = readSettings();
(await nextCall("GET")).release({ retroMode: "live" });
await quick;
slowCall.release({ retroMode: "all" });
for (let i = 0; i < 10 && !slow.done; i += 1) await tick();
assert.ok(slow.done && !slow.error, "更晚的读已经被采用，追平算完成");
assert.equal(calls.length, 0, "没有多发一次读");
assert.equal(retroMode(), "live");

console.log("✓ test-settings-reads 全部通过");
