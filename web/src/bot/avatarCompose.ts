// 生成头像（botAvatar.ts）的拼法，单独一份、不碰浏览器 API：随包六张 DiceBear Notionists（CC0）结构相同 —— 根下那层
// 带遮罩的 <g> 里，按固定顺序排着同样几个部件组（脸、身子、头发、眉眼、鼻子、嘴……每个都是一棵 <g> 子树，里面还有
// 嵌套的 <g>）。拼一张脸 = 每个部件位从六张里挑一份**整棵子树**，再挑一个底色。
//
// 子树按标签配对着取（遇到开标签压栈、闭标签出栈），不按「第一个 </g>」截：部件里套着 <g>，截到第一个闭标签外层就
// 断了，拼出来的 SVG 不闭合、显示成破图。素材标签不配对时直接抛错 —— 那是素材坏了，不是该悄悄拼一张坏图。

// 注释 / 处理指令整段跳过；属性值用引号括起，里面的 > 不算标签结束。
const TAG = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([A-Za-z][\w:.-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'))?)*)\s*(\/?)>/g;

/** 一张素材里那层带遮罩的 <g> 的各个部件组（直属子元素里的 <g>，整棵子树原样），按出现顺序。 */
export function avatarParts(svg: string): string[] {
  const parts: string[] = [];
  const stack: { name: string; start: number }[] = [];
  let layer = -1;
  for (const match of svg.matchAll(TAG)) {
    const [tag, closing, name, attrs = "", selfClosing] = match;
    if (!name) continue;
    if (!closing) {
      const depth = stack.length;
      if (selfClosing) {
        if (layer >= 0 && depth === layer + 1 && name === "g") parts.push(tag);
        continue;
      }
      if (layer < 0 && depth === 1 && name === "g" && /\smask\s*=/.test(attrs)) layer = depth;
      stack.push({ name, start: match.index });
      continue;
    }
    const open = stack.pop();
    if (!open || open.name !== name) throw new Error(`头像素材的标签不配对：</${name}>`);
    if (layer >= 0 && stack.length === layer + 1 && name === "g") parts.push(svg.slice(open.start, match.index + tag.length));
    if (layer >= 0 && stack.length === layer) return parts;
  }
  if (stack.length) throw new Error(`头像素材的标签没闭合：<${stack.at(-1)!.name}>`);
  return parts;
}

export const AVATAR_BACKGROUNDS = ["#b6e3f4", "#c0aede", "#d1d4f9", "#ffd5dc", "#ffdfbf", "#c9ecd9", "#f4e3b6", "#e3e3ea"];

function hash(value: string): number {
  let h = 2166136261;
  for (const char of value) h = Math.imul(h ^ char.charCodeAt(0), 16777619) >>> 0;
  return h;
}

// 同一个 seed 永远同一串数（mulberry32）。
function random(seed: string): () => number {
  let state = hash(seed);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 按 seed 拼一张：每个部件位从各张素材里挑一份，部件位按各张都有的那几个算。 */
export function composeAvatar(seed: string, faces: readonly (readonly string[])[]): string {
  const next = random(seed);
  const pick = <T,>(list: readonly T[]) => list[Math.floor(next() * list.length)]!;
  const slots = Math.min(...faces.map((parts) => parts.length));
  const body = Array.from({ length: slots }, (_, slot) => pick(faces)[slot]!).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1744 1744" fill="none"><mask id="m"><rect width="1744" height="1744" fill="#fff"/></mask><g mask="url(#m)"><rect fill="${pick(AVATAR_BACKGROUNDS)}" width="1744" height="1744"/>${body}</g></svg>`;
}
