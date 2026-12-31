// 从网页用的图标库（Phosphor）取出项目头像能选的那几个，生成 Core/AvatarIcons.swift。跑：node ios/scripts/avatar-icons.mjs
// 圆弧在这里先换成贝塞尔曲线，手机上只要认 M、L、C、Z 四种、全是绝对坐标的路径。
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, source } from "./shared-source.mjs";

const FILE = fileURLToPath(new URL("../Core/AvatarIcons.swift", import.meta.url));

/** 图标库在哪；这份检出没装依赖时是 null。 */
function library() {
  try { return join(dirname(createRequire(join(ROOT, "web/package.json")).resolve("@phosphor-icons/react")), "defs"); } catch { return null; }
}

function outline(text, weight) {
  const from = text.indexOf(`"${weight}"`), section = text.slice(from, text.indexOf("\n  ]", from));
  const found = [...section.matchAll(/createElement\("path", \{ d: "([^"]+)" \}\)/g)];
  if (from < 0 || found.length !== 1 || section.match(/createElement\(/g).length !== 2) throw new Error(`${weight} 不再是单独一条路径`);
  return simplify(found[0][1]);
}

const TAKES = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };

export function simplify(d) {
  const out = [];
  let [x, y, startX, startY, ctrlX, ctrlY, bendX, bendY, last] = [0, 0, 0, 0, 0, 0, 0, 0, ""];
  const text = (value) => String(+value.toFixed(2)).replace(/^(-?)0\./, "$1.");
  const put = (letter, ...values) => out.push(letter + values.map(text).join(" "));
  const curve = (...p) => { put("C", ...p); [ctrlX, ctrlY, x, y] = p.slice(2); };
  for (const [, letter, rest] of d.matchAll(/([a-zA-Z])([^a-zA-Z]*)/g)) {
    const kind = letter.toUpperCase(), size = TAKES[kind], relative = letter !== kind;
    const numbers = kind === "A" ? arcNumbers(rest) : (rest.match(/-?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number);
    if (size === undefined || (size && numbers.length % size)) throw new Error(`不认识的路径：${letter}${rest}`);
    if (!size) { out.push("Z"); [x, y, last] = [startX, startY, "Z"]; continue; }
    for (let i = 0; i < numbers.length; i += size) {
      const n = numbers.slice(i, i + size), [ox, oy] = relative ? [x, y] : [0, 0];
      const p = n.map((value, at) => value + (at % 2 ? oy : ox));
      if (kind === "M" && !i) { put("M", ...p); [x, y, startX, startY] = [...p, ...p]; }
      else if (kind === "M" || kind === "L") { put("L", ...p); [x, y] = p; }
      else if (kind === "H") { x = n[0] + ox; put("L", x, y); }
      else if (kind === "V") { y = n[0] + oy; put("L", x, y); }
      else if (kind === "C") curve(...p);
      else if (kind === "S") curve(...("CS".includes(last) ? [2 * x - ctrlX, 2 * y - ctrlY] : [x, y]), ...p);
      else if (kind === "Q" || kind === "T") {
        [bendX, bendY] = kind === "Q" ? p : "QT".includes(last) ? [2 * x - bendX, 2 * y - bendY] : [x, y];
        const [tx, ty] = p.slice(-2);
        curve(x + (bendX - x) * 2 / 3, y + (bendY - y) * 2 / 3, tx + (bendX - tx) * 2 / 3, ty + (bendY - ty) * 2 / 3, tx, ty);
      }
      else if (kind === "A") {
        const [tx, ty] = [n[5] + ox, n[6] + oy];
        for (const part of arc(x, y, n, tx, ty)) curve(...part);
        [x, y] = [tx, ty];
      } else throw new Error(`没处理过 ${kind}`);
      last = kind;
    }
  }
  return out.join("");
}

/** 圆弧的两个标志位能跟后面的数字连着写（`a8,8,0,0,18,4`），得一位一位地认。 */
function arcNumbers(rest) {
  const numbers = [];
  let left = rest;
  while ((left = left.replace(/^[\s,]+/, ""))) {
    const flag = numbers.length % 7 === 3 || numbers.length % 7 === 4;
    const [found] = left.match(flag ? /^[01]/ : /^-?(?:\d+\.?\d*|\.\d+)/) ?? [];
    if (!found) throw new Error(`圆弧读不懂：${rest}`);
    numbers.push(Number(found));
    left = left.slice(found.length);
  }
  return numbers;
}

/** SVG 规范 B.2.4 的端点式 → 圆心式，再按不超过 90° 一段换成三次贝塞尔。 */
function arc(x1, y1, [rx, ry, degrees, large, sweep], x2, y2) {
  if (degrees) throw new Error("没处理过斜着的圆弧");
  if (x1 === x2 && y1 === y2) return [];
  const [dx, dy] = [(x1 - x2) / 2, (y1 - y2) / 2];
  const grow = Math.max(1, Math.sqrt((dx / rx) ** 2 + (dy / ry) ** 2));
  [rx, ry] = [rx * grow, ry * grow];
  const spread = (rx * dy) ** 2 + (ry * dx) ** 2;
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, (rx * ry) ** 2 - spread) / spread);
  const [cx, cy] = [(k * rx * dy) / ry + (x1 + x2) / 2, (-k * ry * dx) / rx + (y1 + y2) / 2];
  const from = Math.atan2((y1 - cy) / ry, (x1 - cx) / rx);
  let turn = Math.atan2((y2 - cy) / ry, (x2 - cx) / rx) - from;
  if (sweep && turn < 0) turn += 2 * Math.PI;
  if (!sweep && turn > 0) turn -= 2 * Math.PI;
  const parts = Math.ceil(Math.abs(turn) / (Math.PI / 2) - 1e-9), step = turn / parts, reach = (4 / 3) * Math.tan(step / 4);
  return Array.from({ length: parts }, (_, i) => {
    const [a, b] = [from + i * step, from + (i + 1) * step];
    return [
      cx + rx * (Math.cos(a) - reach * Math.sin(a)), cy + ry * (Math.sin(a) + reach * Math.cos(a)),
      cx + rx * (Math.cos(b) + reach * Math.sin(b)), cy + ry * (Math.sin(b) - reach * Math.cos(b)),
      ...(i === parts - 1 ? [x2, y2] : [cx + rx * Math.cos(b), cy + ry * Math.sin(b)]),
    ];
  });
}

export async function render(from = library()) {
  if (!from) throw new Error("没装依赖，取不到图标：先在仓库根 npm install");
  const { PROJECT_AVATAR_ICONS } = await source("shared/src/project-avatar.ts");
  const rows = PROJECT_AVATAR_ICONS.map((name) => {
    const text = readFileSync(join(from, `${name}.es.js`), "utf8");
    return `        "${name}": ("${outline(text, "regular")}", "${outline(text, "bold")}"),`;
  });
  return `// 由 ios/scripts/avatar-icons.mjs 从 @phosphor-icons/react（MIT）生成，下次生成会整份覆盖。

/// 项目头像能选的图标，画在 256×256 的格子里：常规的给大头像，粗的给小头像。
enum AvatarIcons {
    static let side = 256.0

    static let paths: [String: (regular: String, bold: String)] = [
${rows.join("\n")}
    ]
}
`;
}

/** 名单和电脑上能选的一样；装了依赖的话，连画法一起对。 */
export async function upToDate() {
  const held = readFileSync(FILE, "utf8");
  if (library()) return held === (await render());
  const { PROJECT_AVATAR_ICONS } = await source("shared/src/project-avatar.ts");
  return [...held.matchAll(/^ {8}"(\w+)": \(/gm)].map(([, name]) => name).join() === PROJECT_AVATAR_ICONS.join();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(FILE, await render());
