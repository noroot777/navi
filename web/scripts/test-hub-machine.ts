// 一个账号绑几台电脑时，前端怎么认准自己是哪一台（docs/hub.md 6.7）：
//   · 编号只认文档上的 meta；接口和页面地址带上它，已经指明另一台的、别的站的不改，没有 meta（本机直连）一个字不动；
//   · 存储按电脑隔离：同一个键两台各存各的、枚举和 `storage` 事件看不到另一台的，点了名的几项共用；
//   · 前端 build 前置那道检查认得出新写的裸地址，也不误报。
//
// 跑法：npm -w web run test:hub-machine
import assert from "node:assert/strict";
import { bareUrlHits } from "../../scripts/hub-machine-urls.mjs";
import { hubMachine, machineScoped, ownSiteUrl, pageHubMachine, pageUrl } from "../src/lib/hubMachine.ts";
import { isolateStorage, isolateStorageEvents, logicalKey, physicalKey } from "../src/lib/machineStorage.ts";

const A = "aaaa1111";
const B = "bbbb2222";
const origin = "https://hub.example.com";

// ── 这个页面是哪一台 ──────────────────────────────────────────────────────────
const docWith = (content: string | null) => ({
  querySelector: (selector: string) => selector === 'meta[name="navi-hub-machine"]' && content !== null ? { getAttribute: () => content } : null,
}) as unknown as Document;
assert.equal(pageHubMachine(docWith(A)), A);
assert.equal(pageHubMachine(docWith(null)), null);
assert.equal(pageHubMachine(docWith("")), null);
assert.equal(pageHubMachine(undefined), null);
assert.equal(hubMachine, null, "这个进程里没有文档：按本机直连");
assert.equal(pageUrl("/?task=1"), "/?task=1");
assert.equal(machineScoped("navi:lock"), "navi:lock");

// ── 地址带编号 ───────────────────────────────────────────────────────────────
const own = (url: string, machine: string | null = A) => ownSiteUrl(url, machine, origin);
assert.equal(own("/api/tasks"), `/api/tasks?machine=${A}`);
assert.equal(own("/api/fs/raw?path=a%20b"), `/api/fs/raw?path=a%20b&machine=${A}`);
assert.equal(own("/?project=p&task=t#m3"), `/?project=p&task=t&machine=${A}#m3`, "锚点留在最后");
assert.equal(own(`${origin}/?task=t`), `${origin}/?task=t&machine=${A}`, "写成完整网址的站内地址");
assert.equal(own(`/?task=t&machine=${B}`), `/?task=t&machine=${B}`, "指明了另一台的照旧指那一台");
assert.equal(own(`/?task=t&machine=${A}`), `/?task=t&machine=${A}`, "不重复带");
for (const elsewhere of ["https://github.com/a/b?c=1", "http://hub.example.com/", "//evil.example.com/x", "mailto:a@b.c", "data:image/png;base64,AA", "blob:null/1"]) {
  assert.equal(own(elsewhere), elsewhere, `${elsewhere} 不是这个站上的`);
}
assert.equal(own("/api/tasks?x=1", null), "/api/tasks?x=1", "本机直连");

// ── 存储 ────────────────────────────────────────────────────────────────────
assert.equal(physicalKey("navi:draft:t1", A), `navi@${A}:draft:t1`);
assert.equal(physicalKey("navi.lastProject", A), `navi@${A}.lastProject`);
assert.equal(physicalKey("navi.colorTheme", A), "navi.colorTheme", "只关乎怎么看的共用");
assert.equal(physicalKey("third-party", A), "third-party");
assert.equal(logicalKey(`navi@${A}:draft:t1`, A), "navi:draft:t1");
assert.equal(logicalKey(`navi@${B}:draft:t1`, A), null, "另一台的");
assert.equal(logicalKey(`navi@${A}9:x`, A), null, "编号只是前面一段相同");
assert.equal(logicalKey("navi:draft:t1", A), null, "没说是哪一台的旧值");
assert.equal(logicalKey("navi:sidebar-width", A), "navi:sidebar-width");

/** 同一份底层数据，两个标签页（两台电脑）各垫各的。 */
const cells = new Map<string, string>();
const tab = (machine: string) => {
  const proto = {
    getItem: (key: string) => cells.get(key) ?? null,
    setItem: (key: string, value: string) => { cells.set(key, value); },
    removeItem: (key: string) => { cells.delete(key); },
    key: (index: number) => [...cells.keys()][index] ?? null,
  };
  isolateStorage(machine, proto);
  return Object.assign(Object.create(proto) as typeof proto, {
    names: () => [...cells.keys()].map((_, index) => proto.key(index)).filter((name) => name !== null).sort(),
  });
};
const onA = tab(A);
const onB = tab(B);
onA.setItem("navi:draft:t1", "公司那台写的");
assert.equal(onB.getItem("navi:draft:t1"), null, "任务编号一样也看不到另一台的草稿");
onB.setItem("navi:draft:t1", "家里那台写的");
assert.equal(onA.getItem("navi:draft:t1"), "公司那台写的");
onA.setItem("navi:sidebar-width", "300");
assert.equal(onB.getItem("navi:sidebar-width"), "300");
onB.setItem("navi:only-b", "1");
assert.deepEqual(onA.names(), ["navi:draft:t1", "navi:sidebar-width"]);
assert.deepEqual(onB.names(), ["navi:draft:t1", "navi:only-b", "navi:sidebar-width"]);
onA.removeItem("navi:draft:t1");
assert.equal(onB.getItem("navi:draft:t1"), "家里那台写的", "删也只删自己的");

// 别的标签页写的：自己这台的改回代码里的键，另一台的到不了后面的监听。
const target = new EventTarget();
isolateStorageEvents(A, target as unknown as Window);
const heard: (string | null)[] = [];
target.addEventListener("storage", (event) => heard.push((event as StorageEvent).key));
for (const key of [`navi@${A}:draft:t1`, `navi@${B}:draft:t1`, "navi:pair-ticket", null]) {
  const event = new Event("storage");
  Object.defineProperty(event, "key", { value: key, configurable: true });
  target.dispatchEvent(event);
}
assert.deepEqual(heard, ["navi:draft:t1", "navi:pair-ticket", null]);

// ── build 前置那道检查 ────────────────────────────────────────────────────────
const caught = (code: string) => bareUrlHits(code).length;
for (const bad of [
  "const es = new EventSource(`/api/events`);",
  'return <img src="/api/uploads/a.png" />;',
  "return <a href={`/?task=${id}`}>开</a>;",
  'window.open("/hub");',
  'await fetch("/api/tasks");',
  "const url = `/api/tasks/${id}/diff`;",
  'history.replaceState(null, "", next);',
  'window.location.assign("/");',
  'location.href = "/?bot=1";',
  "new EventSource(`${import.meta.env.BASE_URL}api/events`);",
]) assert.equal(caught(bad), 1, `该拦：${bad}`);
for (const good of [
  "const es = new EventSource(apiUrl(`/api/events`));",
  'pushPage("/?task=1");',
  "replacePage(`/?task=${id}`);",
  'if (path.startsWith("/api/")) return;',
  'if (href === "/?") return;',
  'await fetch(apiPath("/tasks"));',
  'window.open(pageUrl(`/?task=${id}`), "_blank");',
]) assert.equal(caught(good), 0, `不该拦：${good}`);
assert.deepEqual(bareUrlHits('\n  fetch("/api/x");'), [{ line: 2, text: 'fetch("/api/x");' }]);
assert.equal(bareUrlHits('fetch("/api/x");', 'fetch("/api/x"); // allow-page-url').length, 0);

console.log("✓ hub-machine：编号只认文档上的、地址都带上、存储两台不串、裸地址拦得住");
