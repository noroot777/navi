// 项目头像：窄栏、侧栏顶行、任务卡片上那枚圆角方块画什么。两端共用这一份形状、校验和默认值。
//
// 默认（列里是 null、或者认不出）是「仓库图标」：在仓库里找 favicon / logo / app 图标，找到就用它，找不到画衬线首字母。
// 大多数项目不用设置就分得开 —— 首字母撞车是项目一多就乱的头号原因。
//
// 颜色存的是色板下标（PROJECT_AVATAR_TONES），不存色值：深浅色两套主题下同一个下标各自调过明暗。null = 按项目 id 算一个。

export const PROJECT_AVATAR_TONE_COUNT = 7;
export const PROJECT_AVATAR_LETTER_LOOKS = ["tint", "outline", "serif"] as const;
export const PROJECT_AVATAR_ICON_LOOKS = ["tint", "mono"] as const;
export const PROJECT_AVATAR_PATTERNS = ["bauhaus", "marble", "pixel", "ring"] as const;
// 图标只认这一份名单（web 那边按名字取 Phosphor 的组件），名单外的值读侧丢掉。
export const PROJECT_AVATAR_ICONS = [
  "Compass", "Plug", "Cat", "Key", "Books", "DeviceMobile", "Newspaper", "Flask",
  "Sparkle", "Scales", "NotePencil", "FilmSlate", "Cube", "MagnifyingGlass", "Scissors", "Table",
  "Rocket", "Leaf", "Lightning", "Code", "Globe", "Heart", "Star", "Coffee",
  "Terminal", "Brain", "Camera", "MusicNote", "Palette", "Robot", "Database", "Shield",
] as const;

export type ProjectAvatarLetterLook = (typeof PROJECT_AVATAR_LETTER_LOOKS)[number];
export type ProjectAvatarIconLook = (typeof PROJECT_AVATAR_ICON_LOOKS)[number];
export type ProjectAvatarPattern = (typeof PROJECT_AVATAR_PATTERNS)[number];
export type ProjectAvatarIcon = (typeof PROJECT_AVATAR_ICONS)[number];

export type ProjectAvatar =
  | { kind: "repo" }
  /** text：一到两个字；null = 项目名首字母。 */
  | { kind: "letter"; look: ProjectAvatarLetterLook; text: string | null; tone: number | null }
  | { kind: "icon"; look: ProjectAvatarIconLook; icon: ProjectAvatarIcon; tone: number | null }
  | { kind: "emoji"; emoji: string }
  /** 按种子画的图案；种子默认取项目 id 的散列，「换一个」就是换种子。 */
  | { kind: "pattern"; pattern: ProjectAvatarPattern; seed: number }
  /** 先 POST /uploads 拿到的文件名。 */
  | { kind: "upload"; file: string };

export const DEFAULT_PROJECT_AVATAR: ProjectAvatar = { kind: "repo" };

/** 仓库里找到的那张图（服务端现找，不落库）：path 是相对仓库根的路径，version 变了图就换了。 */
export interface ProjectRepoIcon {
  path: string;
  version: string;
}

const MAX_TEXT = 2;
const MAX_EMOJI = 16;

const tone = (value: unknown): number | null =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) < PROJECT_AVATAR_TONE_COUNT ? value as number : null;

const oneOf = <T extends string>(list: readonly T[], value: unknown): T | null =>
  (list as readonly unknown[]).includes(value) ? value as T : null;

/** 头像文字按「字」数（中文、emoji 各算一个），不按 UTF-16 码元。 */
function glyphs(value: string): string[] {
  return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)].map((part) => part.segment);
}

/**
 * 认得出就给规整过的值，认不出给 null。写侧拿它拦 400，读侧拿它把脏数据退回默认 ——
 * 列能被手改，一条坏值不该让整个项目列表画不出来。
 */
export function parseProjectAvatar(value: unknown): ProjectAvatar | null {
  const raw = value as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") return null;
  switch (raw.kind) {
    case "repo": return { kind: "repo" };
    case "letter": {
      const look = oneOf(PROJECT_AVATAR_LETTER_LOOKS, raw.look);
      if (!look) return null;
      let text: string | null = null;
      if (typeof raw.text === "string" && raw.text.trim()) {
        const parts = glyphs(raw.text.trim());
        if (parts.length > MAX_TEXT) return null;
        text = parts.join("");
      } else if (raw.text !== undefined && raw.text !== null && raw.text !== "") return null;
      return { kind: "letter", look, text, tone: tone(raw.tone) };
    }
    case "icon": {
      const look = oneOf(PROJECT_AVATAR_ICON_LOOKS, raw.look);
      const icon = oneOf(PROJECT_AVATAR_ICONS, raw.icon);
      return look && icon ? { kind: "icon", look, icon, tone: tone(raw.tone) } : null;
    }
    case "emoji": {
      if (typeof raw.emoji !== "string") return null;
      const emoji = raw.emoji.trim();
      return emoji && emoji.length <= MAX_EMOJI && glyphs(emoji).length === 1 ? { kind: "emoji", emoji } : null;
    }
    case "pattern": {
      const pattern = oneOf(PROJECT_AVATAR_PATTERNS, raw.pattern);
      const seed = raw.seed;
      return pattern && Number.isInteger(seed) && (seed as number) >= 0 && (seed as number) <= 0xffffffff
        ? { kind: "pattern", pattern, seed: seed as number } : null;
    }
    case "upload":
      return typeof raw.file === "string" && /^[^/\\]+\.(png|jpe?g|gif|webp|svg)$/i.test(raw.file) ? { kind: "upload", file: raw.file } : null;
    default: return null;
  }
}

export function normalizeProjectAvatar(value: unknown): ProjectAvatar {
  return parseProjectAvatar(value) ?? DEFAULT_PROJECT_AVATAR;
}

/** 项目 id（或任意字符串）的稳定散列：默认色板下标、图案默认种子都从它来。 */
export function projectAvatarHash(value: string): number {
  let hash = 0;
  for (const char of value) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return hash;
}

/** 首字母：项目名第一个字，拉丁字母转大写。 */
export function projectInitial(name: string): string {
  return (glyphs(name.trim())[0] ?? "P").toUpperCase();
}

/**
 * 两字缩写：名字按 - _ 空格 . 和驼峰拆词，多个词取前两个词的首字（KB、DR），一个词取前两个字（Na、Cc）。
 * 中文名取前两个字。
 */
export function projectAbbreviation(name: string): string {
  const words = name.trim().replace(/([a-z])([A-Z])/g, "$1 $2").split(/[\s\-_.]+/).filter(Boolean);
  if (words.length >= 2) return (glyphs(words[0]!)[0]! + glyphs(words[1]!)[0]!).toUpperCase();
  const parts = glyphs(words[0] ?? "P");
  return parts[0]!.toUpperCase() + (parts[1] ?? "").toLowerCase();
}
