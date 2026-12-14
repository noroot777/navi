import type { BotAvatar } from "@navi/shared/bot";
import { apiPath } from "../lib/apiClient.ts";
import bei from "./avatars/Bei.svg";
import lin from "./avatars/Lin.svg";
import mo from "./avatars/Mo.svg";
import xia from "./avatars/Xia.svg";
import yan from "./avatars/Yan.svg";
import zhou from "./avatars/Zhou.svg";

// Bot 头像画在哪张图上。上传的读附件那条路；生成的（seed）落到随包带的一组 DiceBear Notionists（CC0）上：
// seed 恰好是其中一张的名字就用那张，否则按 seed 稳定地挑一张 —— 同一个 Bot 在哪儿都是同一张脸。
// 前端还没接 DiceBear 本体，seed 只能在这六张里选；接上之后只换这一个函数。
const BUNDLED: Record<string, string> = { bei, lin, mo, xia, yan, zhou };
const FACES = Object.values(BUNDLED);

function hash(value: string): number {
  let h = 0;
  for (const char of value) h = (h * 31 + char.charCodeAt(0)) >>> 0;
  return h;
}

export function botAvatarUrl(avatar: BotAvatar): string {
  if (avatar.kind === "upload") return apiPath(`/uploads/${encodeURIComponent(avatar.file)}`);
  return BUNDLED[avatar.seed.toLowerCase()] ?? FACES[hash(avatar.seed) % FACES.length]!;
}
