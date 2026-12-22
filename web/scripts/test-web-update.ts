// 本机换了前端、页面还开着时提示刷新（web/src/lib/webBuild.ts，docs/hub.md 5.1）：
//   · 文档上的三种身份：指纹、空串（交出时认不出 —— 构建到一半打开的页面）、没有 meta（vite 开发服务器，不比）；
//   · 指纹页：接口报的指纹不同才算旧；空串页：接口报出任何指纹都算旧；没有 meta：永远不提示；
//   · 没带指纹头的响应不改变判断；一旦算旧就锁住，后到的旧响应不把提示收回去。
//
// 跑法：npm -w web run test:web-update
import assert from "node:assert/strict";
import { outdatedBy, pageWebIdentity, webBuildWatcher } from "../src/lib/webBuild.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const served = (hash?: string) => ({ headers: new Headers(hash === undefined ? {} : { "x-navi-web-hash": hash }) });
const doc = (content: string | null) => ({
  querySelector: (selector: string) => {
    assert.equal(selector, 'meta[name="navi-web-hash"]');
    return content === null ? null : { getAttribute: (name: string) => (name === "content" ? content : null) };
  },
}) as unknown as Document;

assert.equal(pageWebIdentity(doc(A)), A);
assert.equal(pageWebIdentity(doc("")), "", "盖了空串：认不出是哪份");
assert.equal(pageWebIdentity(doc(null)), null, "没有 meta：不比");
assert.equal(pageWebIdentity(undefined), null);

assert.equal(outdatedBy(A, A), false);
assert.equal(outdatedBy(A, B), true);
assert.equal(outdatedBy("", A), true, "构建到一半打开的页面，之后本机报出任何指纹都算换过版");
assert.equal(outdatedBy(null, A), false, "vite 开发服务器交的页面不比");
assert.equal(outdatedBy(A, null), false, "没带头的响应不算数");
assert.equal(outdatedBy("", ""), false);

{
  const watcher = webBuildWatcher(A);
  let calls = 0;
  watcher.subscribe(() => { calls += 1; });
  watcher.note(served(A));
  watcher.note(served());
  assert.equal(watcher.outdated(), false, "同一份、或没带头：不提示");
  watcher.note(served(B));
  assert.equal(watcher.outdated(), true, "本机换了一份：提示刷新");
  watcher.note(served(A));
  assert.equal(watcher.outdated(), true, "升级前发出、后到的旧响应不把提示收回去");
  watcher.note(served(B));
  assert.equal(calls, 1, "只通知一次");
}
{
  const watcher = webBuildWatcher("");
  watcher.note(served());
  assert.equal(watcher.outdated(), false, "本机还报不出身份（构建失败、还在构建）：不提示");
  watcher.note(served(A));
  assert.equal(watcher.outdated(), true, "构建中打开的页面，构建完成后提示刷新");
}
{
  const watcher = webBuildWatcher(null);
  watcher.note(served(A));
  assert.equal(watcher.outdated(), false);
}

console.log("test-web-update: ok");
