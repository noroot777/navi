// 预览地址和 token 的形状。代理（preview-proxy*.ts）、签发（preview-access.ts）、Hub 的预览域名（hub/preview-*.ts）
// 都从这里认，两头对得上。
//
// 地址是 `/preview/<任务>/<token>/<服务>/…`。token 有两种，一眼分得清：
//  · 直接在本机或局域网打开的：48 位十六进制随机数。
//  · 经 Hub 打开的：前面多 32 位，是这台机器的指纹开头，Hub 靠它找到该转给哪台本机（docs/hub.md 13.2）。
//    它只用来找机器，不是凭证；凭证还是后面那 48 位。
import { randomBytes } from "node:crypto";

const MACHINE_HEX = 32;

/** 两种 token 都认的正则片段。 */
export const PREVIEW_TOKEN = `(?:[a-f0-9]{${MACHINE_HEX}})?[a-f0-9]{48}`;

/** 经 Hub 打开的 token 里写的机器标识。 */
export const previewMachineOf = (fingerprint: string): string => fingerprint.slice(0, MACHINE_HEX).toLowerCase();

/** `machine` 为 null = 直接在本机或局域网打开的。 */
export const mintPreviewToken = (machine: string | null): string => `${machine ?? ""}${randomBytes(24).toString("hex")}`;

export interface PreviewPath {
  taskId: string;
  token: string;
  /** token 里写的机器标识；直接打开的是 null。 */
  machine: string | null;
  serviceId: string;
  /** 服务之后那一段，带开头的斜杠；地址停在服务名上时是 undefined。 */
  rest: string | undefined;
}

const PATH = new RegExp(`^/preview/([A-Za-z0-9_-]{1,80})/(${PREVIEW_TOKEN})/([A-Za-z0-9_-]{1,64})(/.*)?$`);

export function parsePreviewPath(pathname: string): PreviewPath | null {
  const match = PATH.exec(pathname);
  if (!match) return null;
  const token = match[2]!;
  return { taskId: match[1]!, token, machine: token.length > 48 ? token.slice(0, MACHINE_HEX) : null, serviceId: match[3]!, rest: match[4] };
}

const TOKEN_IN = new RegExp(`^/preview/[^/]+/(${PREVIEW_TOKEN})(?:/|$)`);

/** 地址里写的 token，不管后面那一段像不像一个服务。 */
export const previewTokenIn = (pathname: string): string | null => TOKEN_IN.exec(pathname)?.[1] ?? null;

/** 认领暗号（preview-access.ts）种在浏览器里的名字。`ashpv_client_` 撞不上改写应用 cookie 的 `ashpv_<token>_`。 */
export const previewClaimCookie = (token: string): string => `ashpv_client_${token}`;

/** Hub 随请求带来的预览域名（shared/src/hub.ts `HUB_FORWARD_HEADERS.previewOrigin`）。只收 `https://<域名>` 本身。 */
export function hubPreviewOriginOf(value: string | undefined): string | null {
  try {
    return value && value.startsWith("https://") && new URL(value).origin === value ? value : null;
  } catch {
    return null;
  }
}

/** 认领暗号的形状。 */
export const PREVIEW_CLAIM = /^[a-f0-9]{32}$/;
/** 一张预览凭证最长活多久。 */
export const PREVIEW_GRANT_LIFE_MS = 8 * 60 * 60_000;
