import type { BotAvatar } from "@navi/shared/bot";
import { apiPath } from "../lib/apiClient.ts";
import bei from "./avatars/Bei.svg?raw";
import lin from "./avatars/Lin.svg?raw";
import mo from "./avatars/Mo.svg?raw";
import xia from "./avatars/Xia.svg?raw";
import yan from "./avatars/Yan.svg?raw";
import zhou from "./avatars/Zhou.svg?raw";
import { avatarParts, composeAvatar } from "./avatarCompose.ts";

// Bot 头像画在哪张图上。上传的读附件那条路；生成的（seed）由随包带的六张 DiceBear Notionists（CC0）按部件拼出来
// （avatarCompose.ts）：同一个 seed 在哪儿都是同一张脸，换一批 seed 就是另一批脸。seed 恰好是其中一张的名字就用那张原图。

const ORIGINALS: Record<string, string> = { bei, lin, mo, xia, yan, zhou };

let faces: string[][] | null = null;
const compose = (seed: string) => composeAvatar(seed, faces ??= Object.values(ORIGINALS).map(avatarParts));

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
