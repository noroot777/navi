// Hub 自己的设置（hub-routes.md「Hub 自己的设置走 /hub/settings」）：官方前端产物从哪儿下载（docs/hub.md 5.3，国内
// 服务器连 GitHub 不稳时改成镜像），和预览域名（第 13 节）。网页上 `/api/hub/settings` 和命令行 `navi hub set …`
// 写的是同一份，每次都现读，改了不用重启。
import type { HubSettingsView } from "@navi/shared/hub";
import { relayHostOf } from "@navi/shared/push-relay";
import { getAppSettings, writeSystemSetting } from "../app-settings.js";
import { instanceConfig } from "../auth/mode.js";
import { DEFAULT_WEB_DOWNLOAD_BASE } from "./release-key.js";

export class HubSettingError extends Error {}

/** `""` 或 `default` = 用缺省地址；否则只收 http(s) 地址，不带参数，去掉末尾的斜杠。 */
export function normalizeDownloadBase(input: string): string {
  const text = input.trim();
  if (!text || text === "default") return "";
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new HubSettingError(`不是合法的地址：${text}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new HubSettingError("下载地址只能是 https:// 或 http:// 开头");
  if (url.search || url.hash || url.username || url.password) throw new HubSettingError("下载地址不带参数、锚点和账号密码");
  return url.toString().replace(/\/+$/, "");
}

export async function webDownloadBase(): Promise<string> {
  return (await getAppSettings()).hubWebDownloadBase || DEFAULT_WEB_DOWNLOAD_BASE;
}

export async function setWebDownloadBase(input: string): Promise<string> {
  const value = normalizeDownloadBase(input);
  await writeSystemSetting("hubWebDownloadBase", value);
  return value;
}

/**
 * 预览域名。`""` 或 `off` = 不提供预览。只收 `https://<域名>`：和主域名主机名不能相同（换个端口也不行，cookie 不分
 * 端口，那样登录 cookie 会一起带过来）。`publicUrl` 是 Hub 自己的公网地址。
 */
export function normalizePreviewUrl(input: string, publicUrl: string): string {
  const text = input.trim();
  if (!text || text === "off") return "";
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new HubSettingError(`不是合法的地址：${text}。要写成 https://preview.<域名>`);
  }
  if (url.protocol !== "https:") throw new HubSettingError("预览域名只能是 https:// 开头：页面从 https 打开，浏览器不会加载 http 的预览");
  if (url.username || url.password) throw new HubSettingError("预览域名不带账号密码");
  if (url.pathname !== "/" || url.search || url.hash) throw new HubSettingError(`预览域名只写到域名为止，不带路径和参数：${url.origin}`);
  if (publicUrl && hostnameOf(url) === hostnameOf(new URL(publicUrl))) {
    throw new HubSettingError(`预览域名不能和 Hub 的主域名（${new URL(publicUrl).hostname}）相同：预览跑的是各人电脑上的代码，放在主域名下会拿到登录状态。用一个单独的子域名，比如 https://preview.${new URL(publicUrl).hostname}`);
  }
  if (publicUrl && hostnameOf(url) === relayHostOf(publicUrl)) throw new HubSettingError(`${hostnameOf(url)} 留给手机通知的转发用，预览换一个子域名`);
  return url.origin;
}

/** 末尾带点的是同一个主机名。 */
const hostnameOf = (url: URL): string => url.hostname.replace(/\.$/, "");

/** 此刻的预览域名（只到 origin），没配是 `""`。 */
export async function hubPreviewUrl(): Promise<string> {
  return (await getAppSettings()).hubPreviewUrl;
}

export async function setPreviewUrl(input: string): Promise<string> {
  const value = normalizePreviewUrl(input, (await instanceConfig()).hubPublicUrl);
  await writeSystemSetting("hubPreviewUrl", value);
  return value;
}

export async function hubSettingsView(): Promise<HubSettingsView> {
  const [{ hubPublicUrl }, settings] = await Promise.all([instanceConfig(), getAppSettings()]);
  return { publicUrl: hubPublicUrl, webDownloadBase: settings.hubWebDownloadBase, defaultWebDownloadBase: DEFAULT_WEB_DOWNLOAD_BASE, previewUrl: settings.hubPreviewUrl };
}
