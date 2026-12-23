// 网页产物预览（task-page.ts）地址里那段令牌：签发、核对，和 Hub 从它认出该转给哪台本机。
//
// 地址是 `/api/tasks/<任务>/page/<令牌>/<文件>`。令牌有两种，按形状一眼分得清：
//  · 直接在本机或局域网打开的：22 位，对任务算的 HMAC。来的人已经过了身份闸，它只挡第三方站点。
//  · 经 Hub 打开的：72 位十六进制 = 32 位机器标识 + 8 位过期时间（秒）+ 32 位 HMAC。
//
// 经 Hub 的为什么要多写这些（docs/hub.md 3.5）：网页在不透明源里跑，它引用的样式、脚本、图片和字体都算跨站请求，
// 不带 Hub 的登录 cookie，相对地址里也没有 `?machine=`。Hub 要转这些请求，就只能靠地址本身认出是哪台机器、凭地址
// 本身放行。而页面脚本读得到自己的地址，所以它活不过 `PREVIEW_GRANT_LIFE_MS`，隧道被收回时当场作废
// （`revokeHubPageTokens`），换到直连上也不认。
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { PREVIEW_GRANT_LIFE_MS } from "./preview-token.js";

// 进程级密钥：重启即失效。地址本来就是每次读文件时现拿的，不需要跨重启稳定。
const LOCAL_SECRET = randomBytes(32);
let hubSecret = randomBytes(32);

/** 过期时间按这个取整：同一份文件重新读几次，拿到的地址不变，开着的网页不会跟着重载。 */
const EXPIRY_STEP_MS = 60 * 60_000;

const sameText = (expected: string, candidate: string): boolean => {
  const a = Buffer.from(expected);
  const b = Buffer.from(candidate);
  return a.length === b.length && timingSafeEqual(a, b);
};

const localToken = (taskId: string): string => createHmac("sha256", LOCAL_SECRET).update(taskId).digest("base64url").slice(0, 22);

/** `head` = 机器标识 + 过期时间，和任务一起签进去，改哪一段都对不上。 */
const hubToken = (taskId: string, head: string): string =>
  head + createHmac("sha256", hubSecret).update(`${head}\n${taskId}`).digest("hex").slice(0, 32);

/** `machine`：经 Hub 来的请求给这台机器的标识（preview-token.ts `previewMachineOf`），直接来的给 null。 */
export function mintPageToken(taskId: string, machine: string | null, now = Date.now()): string {
  if (machine === null) return localToken(taskId);
  const expires = Math.floor(now / EXPIRY_STEP_MS) * EXPIRY_STEP_MS + PREVIEW_GRANT_LIFE_MS;
  return hubToken(taskId, machine + Math.floor(expires / 1000).toString(16).padStart(8, "0"));
}

const HUB_TOKEN = /^([a-f0-9]{32})([a-f0-9]{8})[a-f0-9]{32}$/;

/** `machine` 同上，说的是**这次请求**怎么来的：经 Hub 签的只在经 Hub 来的请求上有效，直连的只在直连上有效。 */
export function pageTokenValid(taskId: string, token: string, machine: string | null, now = Date.now()): boolean {
  if (machine === null) return sameText(localToken(taskId), token);
  const match = HUB_TOKEN.exec(token);
  if (!match || match[1] !== machine || parseInt(match[2]!, 16) * 1000 <= now) return false;
  return sameText(hubToken(taskId, match[1] + match[2]!), token);
}

/** 经 Hub 签发的全部作废（preview-access.ts `revokeHubPreviews` 一并调）。 */
export function revokeHubPageTokens(): void {
  hubSecret = randomBytes(32);
}

const PAGE_PATH = /^\/api\/tasks\/[^/]+\/page\/([a-f0-9]{72})\/(.+)$/;

/** Hub 用：经 Hub 打开的网页地址里写的机器标识和文件路径。别的地址（含老版本机发的短令牌）是 null。 */
export function parseHubPagePath(pathname: string): { machine: string; file: string } | null {
  const match = PAGE_PATH.exec(pathname);
  if (!match) return null;
  try {
    return { machine: match[1]!.slice(0, 32), file: decodeURIComponent(match[2]!) };
  } catch {
    return null;
  }
}
