import { projectAvatarHash, type ProjectAvatar, type ProjectAvatarPattern } from "@navi/shared/project-avatar";

// 项目头像里算出来的那几样：默认颜色、图案画哪几块。只算不画：网页在 projectAvatarArt.tsx 里画成 SVG，
// iOS 应用（ios/Core/AvatarArt.swift）照着重写了一份，ios/scripts/avatar-samples.mjs 拿这里的答案对。

// 项目色：头像自己设了就用它，没设按项目 id 算（前六个是彩色，第七个是灰）。
const DEFAULT_TONES = 6;
export function projectTone(project: { id: string }, avatar: ProjectAvatar): number {
  return "tone" in avatar && avatar.tone !== null ? avatar.tone : projectAvatarHash(project.id) % DEFAULT_TONES;
}

// 几套压着饱和度的配色，图案从里面取色：整条窄栏摆满时不该是一面彩旗墙。
const PALETTES = [
  ["#264653", "#2a9d8f", "#e9c46a", "#f4a261", "#e76f51"],
  ["#3d405b", "#81b29a", "#f2cc8f", "#e07a5f", "#f4f1de"],
  ["#22223b", "#4a4e69", "#9a8c98", "#c9ada7", "#f2e9e4"],
  ["#003049", "#669bbc", "#fdf0d5", "#c1121f", "#780000"],
  ["#2b2d42", "#8d99ae", "#edf2f4", "#ef233c", "#d90429"],
  ["#606c38", "#283618", "#fefae0", "#dda15e", "#bc6c25"],
  ["#0b3954", "#087e8b", "#bfd7ea", "#ff5a5f", "#c81d25"],
] as const;

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const luminance = (hex: string) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
};

/** 「换一个」给的下一批种子：同一个起点永远是同一批，第一张就是默认那张。 */
export function patternSeeds(base: number, count: number): number[] {
  return Array.from({ length: count }, (_, i) => (base + i * 7919) >>> 0);
}

/** 图案里的一块，坐标都在 34×34 的格子里。rotate 是度数：方块绕格子中心转，椭圆也是。fill 是 null 的用项目色画。 */
export type PatternShape =
  | { kind: "rect"; x: number; y: number; width: number; height: number; rotate: number; fill: string | null }
  | { kind: "ellipse"; cx: number; cy: number; rx: number; ry: number; rotate: number; fill: string }
  | { kind: "polygon"; points: [number, number][]; opacity: number; fill: string };

export interface PatternDrawing {
  /** null = 不铺底，露出方块自己的浅底。 */
  background: string | null;
  /** 所有块画在一起再模糊（高斯标准差）；0 = 不模糊。 */
  blur: number;
  shapes: PatternShape[];
}

const circle = (cx: number, cy: number, r: number, fill: string): PatternShape => ({ kind: "ellipse", cx, cy, rx: r, ry: r, rotate: 0, fill });

/** 按种子算一张 34×34 的图案。 */
export function patternDrawing(pattern: ProjectAvatarPattern, seed: number): PatternDrawing {
  const next = random(seed);
  const palette = PALETTES[seed % PALETTES.length]!;
  if (pattern === "bauhaus") {
    // 底色取这套里最浅的，形状用其余几个：不发黑。
    const [background, ...rest] = [...palette].sort((a, b) => luminance(b) - luminance(a));
    const pick = () => rest[Math.floor(next() * rest.length)]!;
    const [bar, disc, wedge] = [pick(), pick(), pick()];
    const barX = 4 + next() * 10, barY = 12 + next() * 8, rotate = Math.floor(next() * 4) * 45;
    const cx = 6 + next() * 22, cy = 6 + next() * 22, r = 8 + next() * 7;
    const ax = next() * 14, bx = 17 + next() * 6, by = 16 + next() * 8;
    return {
      background: background!, blur: 0, shapes: [
        { kind: "rect", x: barX, y: barY, width: 26, height: 7, rotate, fill: bar },
        circle(cx, cy, r, disc),
        { kind: "polygon", points: [[ax, 34], [bx, by], [34, 34]], opacity: 0.95, fill: wedge },
      ],
    };
  }
  if (pattern === "marble") {
    return {
      background: palette[1 + (seed % 3)]!, blur: 4.5,
      shapes: [palette[3], palette[2], palette[4]].map((fill) => ({
        kind: "ellipse", fill, cx: next() * 34, cy: next() * 34, rx: 10 + next() * 14, ry: 7 + next() * 10, rotate: next() * 180,
      })),
    };
  }
  if (pattern === "pixel") {
    // 5×5 左右对称，用项目色画在浅色底上，跟着深浅色主题走。
    const cells: [number, number][] = [];
    for (let y = 0; y < 5; y++) for (let x = 0; x < 3; x++) if (next() > 0.5) {
      cells.push([x, y]);
      if (x < 2) cells.push([4 - x, y]);
    }
    return { background: null, blur: 0, shapes: cells.map(([x, y]) => ({ kind: "rect", x: 5 + x * 4.8, y: 5 + y * 4.8, width: 4.8, height: 4.8, rotate: 0, fill: null })) };
  }
  const cx = 10 + next() * 14, cy = 10 + next() * 14;
  return { background: palette[4], blur: 0, shapes: [30, 22, 14, 7].map((r, i) => circle(cx, cy, r, palette[i]!)) };
}
