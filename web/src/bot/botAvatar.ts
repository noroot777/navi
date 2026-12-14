import type { BotAvatar } from "@navi/shared/bot";
import { apiPath } from "../lib/apiClient.ts";
import bei from "./avatars/Bei.svg?raw";
import lin from "./avatars/Lin.svg?raw";
import mo from "./avatars/Mo.svg?raw";
import xia from "./avatars/Xia.svg?raw";
import yan from "./avatars/Yan.svg?raw";
import zhou from "./avatars/Zhou.svg?raw";

// Bot 头像画在哪张图上。上传的读附件那条路；生成的（seed）由随包带的六张 DiceBear Notionists（CC0）拼出来：
// 每张图都是同一套部件（脸、身子、头发、眉眼、鼻子、嘴……各在固定的位置上一组），按 seed 从六张里各挑一份部件、
// 再挑一个底色 —— 同一个 seed 在哪儿都是同一张脸，换一批 seed 就是另一批脸。seed 恰好是其中一张的名字就用那张原图。

const ORIGINALS: Record<string, string> = { bei, lin, mo, xia, yan, zhou };
const BACKGROUNDS = ["#b6e3f4", "#c0aede", "#d1d4f9", "#ffd5dc", "#ffdfbf", "#c9ecd9", "#f4e3b6", "#e3e3ea"];
const PART = /<g transform="translate\((\d+ \d+)\)">([\s\S]*?)<\/g>/g;

type Parts = Map<string, string>;

// 每张图拆成「位置 → 那一组」。同一个位置出现两次的（眉毛和眼镜叠在一处）按第几次区分。
function partsOf(svg: string): { order: string[]; parts: Parts } {
  const order: string[] = [];
  const parts: Parts = new Map();
  const seen = new Map<string, number>();
  for (const match of svg.matchAll(PART)) {
    const nth = (seen.get(match[1]!) ?? 0) + 1;
    seen.set(match[1]!, nth);
    const key = `${match[1]}#${nth}`;
    order.push(key);
    parts.set(key, match[0]);
  }
  return { order, parts };
}

let library: { slots: string[]; sources: Parts[] } | null = null;
function faces() {
  if (library) return library;
  const split = Object.values(ORIGINALS).map(partsOf);
  // 部件的叠放顺序取部件最全的那一张：后画的盖在先画的上面。
  const slots = split.reduce((most, face) => face.order.length > most.length ? face.order : most, [] as string[]);
  library = { slots, sources: split.map((face) => face.parts) };
  return library;
}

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

function compose(seed: string): string {
  const { slots, sources } = faces();
  const next = random(seed);
  const pick = <T,>(list: readonly T[]) => list[Math.floor(next() * list.length)]!;
  const body = slots.flatMap((slot) => {
    const having = sources.filter((parts) => parts.has(slot));
    // 不是每张都有的部件（胡子之类）只偶尔戴上。
    if (having.length < sources.length && next() > having.length / sources.length) return [];
    return [pick(having).get(slot)!];
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1744 1744" fill="none"><mask id="m"><rect width="1744" height="1744" fill="#fff"/></mask><g mask="url(#m)"><rect fill="${pick(BACKGROUNDS)}" width="1744" height="1744"/>${body}</g></svg>`;
}

const urls = new Map<string, string>();
const dataUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

export function botAvatarUrl(avatar: BotAvatar): string {
  if (avatar.kind === "upload") return apiPath(`/uploads/${encodeURIComponent(avatar.file)}`);
  const key = avatar.seed.toLowerCase();
  let url = urls.get(key);
  if (!url) {
    url = dataUrl(ORIGINALS[key] ?? compose(key));
    urls.set(key, url);
  }
  return url;
}
