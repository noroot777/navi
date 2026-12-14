// 生成头像（src/bot/avatarCompose.ts）：部件按整棵子树取（素材里 <g> 套 <g>），拼出来的每一张都得是配得上对的 SVG ——
// 以前按「第一个 </g>」截，外层断开，有的 seed 显示成破图（审查实测 p4fle2wrfx）。
// 跑：npm -w web run test:bot-avatar
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { avatarParts, composeAvatar } from "../src/bot/avatarCompose.ts";

const dir = join(import.meta.dirname, "../src/bot/avatars");
const sources = readdirSync(dir).filter((name) => name.endsWith(".svg")).map((name) => readFileSync(join(dir, name), "utf8"));
assert.equal(sources.length, 6);

// 跟被测代码不同的另一种读法：逐个标签压栈出栈，配不上、有没闭合的都算坏。
function wellFormed(svg) {
  const stack = [];
  for (const match of svg.matchAll(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([A-Za-z][\w:.-]*)[^>]*?(\/?)>/g)) {
    const [, closing, name, selfClosing] = match;
    if (!name || selfClosing) continue;
    if (!closing) stack.push(name);
    else if (stack.pop() !== name) return false;
  }
  return stack.length === 0;
}
const count = (svg, pattern) => svg.match(pattern)?.length ?? 0;

const faces = sources.map(avatarParts);
for (const parts of faces) {
  assert.equal(parts.length, faces[0].length, "六张素材的部件位一样多");
  for (const part of parts) {
    assert.ok(part.startsWith("<g") && part.endsWith("</g>"), part.slice(0, 60));
    assert.ok(wellFormed(part), "每个部件自己就是一棵完整的子树");
  }
}
assert.ok(faces[0].length >= 8, `部件位 ${faces[0].length}`);
assert.ok(faces.some((parts) => parts.some((part) => count(part, /<g[\s>]/g) > 1)), "素材里确实有嵌套的 <g>（这正是要配对着取的原因）");

for (const seed of ["p4fle2wrfx", ...Array.from({ length: 500 }, (_, i) => `seed${i}x${(i * 7919).toString(36)}`)]) {
  const svg = composeAvatar(seed, faces);
  assert.ok(wellFormed(svg), `seed ${seed} 拼出来的 SVG 标签配不上`);
  assert.equal(count(svg, /<g[\s>]/g), count(svg, /<\/g>/g), seed);
  assert.equal(composeAvatar(seed, faces), svg, "同一个 seed 永远同一张");
}
assert.notEqual(composeAvatar("a1", faces), composeAvatar("b2", faces), "不同 seed 不同的脸");
assert.throws(() => avatarParts('<svg><g mask="url(#m)"><g><path/></g></svg>'), /没闭合|不配对/, "素材坏了就抛错，不拼坏图");

console.log("bot avatar ok");
