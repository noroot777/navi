import { useId } from "react";
import {
  Books, Brain, Camera, Cat, Code, Coffee, Compass, Cube, Database, DeviceMobile, FilmSlate, Flask, Globe, Heart, Key, Leaf,
  Lightning, MagnifyingGlass, MusicNote, NotePencil, Palette, Plug, Robot, Rocket, Scales, Scissors, Shield, Sparkle, Star,
  Table, Terminal, Newspaper, type Icon,
} from "@phosphor-icons/react";
import type { ProjectAvatarIcon, ProjectAvatarPattern } from "@navi/shared/project-avatar";

// 项目头像里不是字的那几样：可选的图标、按种子画的四种图案。样机 docs/demos/bot-sidebar/v5。

export const PROJECT_ICON_COMPONENTS: Record<ProjectAvatarIcon, Icon> = {
  Compass, Plug, Cat, Key, Books, DeviceMobile, Newspaper, Flask, Sparkle, Scales, NotePencil, FilmSlate, Cube, MagnifyingGlass,
  Scissors, Table, Rocket, Leaf, Lightning, Code, Globe, Heart, Star, Coffee, Terminal, Brain, Camera, MusicNote, Palette, Robot,
  Database, Shield,
};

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

/** 按种子画一张 34×34 的图案，铺满整格（外面那层负责圆角）。 */
export function PatternArt({ pattern, seed }: { pattern: ProjectAvatarPattern; seed: number }) {
  const filterId = useId();
  const next = random(seed);
  const palette = PALETTES[seed % PALETTES.length]!;
  const box = { viewBox: "0 0 34 34", width: "100%", height: "100%", "aria-hidden": true } as const;
  if (pattern === "bauhaus") {
    // 底色取这套里最浅的，形状用其余几个：不发黑。
    const [bg, ...rest] = [...palette].sort((a, b) => luminance(b) - luminance(a));
    const pick = () => rest[Math.floor(next() * rest.length)]!;
    const [bar, disc, wedge] = [pick(), pick(), pick()];
    const barX = 4 + next() * 10, barY = 12 + next() * 8, rot = Math.floor(next() * 4) * 45;
    const cx = 6 + next() * 22, cy = 6 + next() * 22, r = 8 + next() * 7;
    const ax = next() * 14, bx = 17 + next() * 6, by = 16 + next() * 8;
    return (
      <svg {...box}>
        <rect width="34" height="34" fill={bg} />
        <rect x={barX} y={barY} width="26" height="7" fill={bar} transform={`rotate(${rot} 17 17)`} />
        <circle cx={cx} cy={cy} r={r} fill={disc} />
        <path d={`M${ax} 34 L${bx} ${by} L34 34Z`} fill={wedge} opacity="0.95" />
      </svg>
    );
  }
  if (pattern === "marble") {
    const blobs = [palette[3], palette[2], palette[4]].map((fill) => ({
      fill, cx: next() * 34, cy: next() * 34, rx: 10 + next() * 14, ry: 7 + next() * 10, rot: next() * 180,
    }));
    return (
      <svg {...box}>
        <defs><filter id={filterId} x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="4.5" /></filter></defs>
        <rect width="34" height="34" fill={palette[1 + (seed % 3)]} />
        <g filter={`url(#${filterId})`}>
          {blobs.map((blob, i) => <ellipse key={i} cx={blob.cx} cy={blob.cy} rx={blob.rx} ry={blob.ry} fill={blob.fill} transform={`rotate(${blob.rot} 17 17)`} />)}
        </g>
      </svg>
    );
  }
  if (pattern === "pixel") {
    // 5×5 左右对称，用项目色（currentColor）画在浅色底上，跟着深浅色主题走。
    const cells: [number, number][] = [];
    for (let y = 0; y < 5; y++) for (let x = 0; x < 3; x++) if (next() > 0.5) {
      cells.push([x, y]);
      if (x < 2) cells.push([4 - x, y]);
    }
    return (
      <svg {...box}>
        {cells.map(([x, y]) => <rect key={`${x}-${y}`} x={5 + x * 4.8} y={5 + y * 4.8} width="4.8" height="4.8" fill="currentColor" />)}
      </svg>
    );
  }
  const cx = 10 + next() * 14, cy = 10 + next() * 14;
  return (
    <svg {...box}>
      <rect width="34" height="34" fill={palette[4]} />
      {[30, 22, 14, 7].map((r, i) => <circle key={r} cx={cx} cy={cy} r={r} fill={palette[i]} />)}
    </svg>
  );
}
