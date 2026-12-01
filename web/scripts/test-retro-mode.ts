// 整理档位的前端单点（src/retro/retroModeStore.ts）：显示哪一档、改档怎么排、谁的回执算数。
// 跑：npm -w web run test:retro-mode
//
// 前三轮审查踩过的都是「哪份读到的算新」：撤回的读晚到、旧读晚到盖新读、无关字段的保存挂住把追平一直堵着。
// 档位现在只认服务端修订号（RetroStatus.modeRevision），钉住：
//   ① 修订号小的晚到，不盖修订号大的 —— 不管哪条请求先发、哪条先回；
//   ② 点了立刻显示点的那一档；连点两下按点的先后一条条发（第二条等第一条落地才发）；
//   ③ 队清空后显示确认过的那份：最后一笔回执带回的修订号，或者之后别处改的更大的修订号；
//   ④ 没存上：提示一声，显示落回服务端那一档；
//   ⑤ 点的跟眼下显示的一样，不发请求。
// 不起浏览器：fetch 换成手动放行的桩。
import assert from "node:assert/strict";
import type { RetroMode, RetroStatus } from "@navi/shared/retro";

type Pending = { method: string; url: string; body: unknown; release: (status: Partial<RetroStatus>) => void; fail: (status: number) => void };
const calls: Pending[] = [];
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  return await new Promise<Response>((resolve) => {
    calls.push({
      method: init?.method ?? "GET",
      url: String(input),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      release: (status) => resolve(new Response(JSON.stringify(status), { status: 200 })),
      fail: (code) => resolve(new Response(JSON.stringify({ error: "存不进去" }), { status: code })),
    });
  });
}) as typeof fetch;

const { chooseRetroMode, noteRetroStatus, shownRetroMode } = await import("../src/retro/retroModeStore.ts");

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function flush() { for (let i = 0; i < 5; i += 1) await tick(); }
async function nextPut(): Promise<Pending> {
  for (let i = 0; i < 50; i += 1) {
    const index = calls.findIndex((call) => call.method === "PUT");
    if (index >= 0) return calls.splice(index, 1)[0]!;
    await tick();
  }
  throw new Error("等不到 PUT /retro/mode");
}
const at = (mode: RetroMode, modeRevision: number) => ({ mode, modeRevision });
const notes: string[] = [];
const notify = (message: string) => { notes.push(message); };

// ① 修订号定新旧，不看到达先后。
assert.equal(shownRetroMode(), null, "还没读到过");
noteRetroStatus(at("all", 3));
noteRetroStatus(at("paused", 5));
noteRetroStatus(at("all", 4));
assert.equal(shownRetroMode(), "paused", "修订号 4 的晚到，不盖修订号 5 的");
noteRetroStatus(at("live", 5));
assert.equal(shownRetroMode(), "paused", "同一个修订号不重复认");

// ② 点了立刻显示；连点按先后一条条发。
const first = chooseRetroMode("all", notify);
assert.equal(shownRetroMode(), "all", "点了立刻显示");
const second = chooseRetroMode("live", notify);
assert.equal(shownRetroMode(), "live", "显示最后点的");
const put1 = await nextPut();
assert.deepEqual(put1.body, { mode: "all" });
await flush();
assert.equal(calls.length, 0, "第一笔没落地，第二笔不发");
// 别处的读在这期间回来一份旧的：不打断正在排的选择。
noteRetroStatus(at("paused", 5));
assert.equal(shownRetroMode(), "live");
put1.release(at("all", 6));
await first;
assert.equal(shownRetroMode(), "live", "队里还有一笔，照旧显示最后点的");
const put2 = await nextPut();
assert.deepEqual(put2.body, { mode: "live" });
put2.release(at("live", 7));
await second;

// ③ 队清空后显示确认过的那份；之后修订号更大的别处改动照样认。
assert.equal(shownRetroMode(), "live", "最后一笔的回执带回了包含它的修订号，不闪回");
noteRetroStatus(at("paused", 6));
assert.equal(shownRetroMode(), "live", "比回执旧的读不算数");
noteRetroStatus(at("paused", 8));
assert.equal(shownRetroMode(), "paused", "别处后来改的照样跟上");

// ④ 没存上：提示，落回服务端那一档。
const failing = chooseRetroMode("all", notify);
assert.equal(shownRetroMode(), "all");
(await nextPut()).fail(403);
await failing;
assert.equal(notes.length, 1);
assert.match(notes[0]!, /整理档位没存上：存不进去/);
assert.equal(shownRetroMode(), "paused", "落回服务端那一档");

// ⑤ 跟眼下显示的一样不发。
await chooseRetroMode("paused", notify);
await flush();
assert.equal(calls.length, 0, "没发请求");

console.log("✓ test-retro-mode 全部通过");
