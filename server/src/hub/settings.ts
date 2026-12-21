// Hub 自己的设置（hub-routes.md「Hub 自己的设置走 /hub/settings」）。现在只有一项：官方前端产物从哪儿下载
// （docs/hub.md 5.3，国内服务器连 GitHub 不稳时改成镜像）。网页上 `/api/hub/settings` 和命令行
// `navi hub set web-download-base` 写的是同一个键。
import type { HubSettingsView } from "@navi/shared/hub";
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

export async function hubSettingsView(): Promise<HubSettingsView> {
  const [{ hubPublicUrl }, settings] = await Promise.all([instanceConfig(), getAppSettings()]);
  return { publicUrl: hubPublicUrl, webDownloadBase: settings.hubWebDownloadBase, defaultWebDownloadBase: DEFAULT_WEB_DOWNLOAD_BASE };
}
