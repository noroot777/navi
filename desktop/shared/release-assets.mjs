// 一个版本一个 Release（tag v<版本>）：里面必须有的文件 —— 两个 dmg、Windows 安装包、两个架构的 Linux 服务器版
// （各带 .sha256 和发布签名 .sig）、前端产物包。合并发布（release-together.mjs）按它判齐了没有；putOnRelease 按它认出「这是共用的
// Release」，单平台入口（single）不碰。
import { distributionName } from "../macos/scripts/architecture.mjs";
import { installerName } from "../windows/scripts/release-state.mjs";

export const releaseTag = (version) => `v${version}`;
export const linuxServerName = (version, arch) => `navi-${version}-linux-${arch}.tar.gz`;
/** Linux 服务器版的发布签名：Hub 在网页上更新自己时按它验（server/src/hub/program-package.ts）。 */
export const linuxSignatureName = (version, arch) => `${linuxServerName(version, arch)}.sig`;
export const webBundleName = (version) => `navi-web-${version}.tar.gz`;
export const releaseAssets = (version) => [
  distributionName(version, "arm64"), distributionName(version, "x64"), installerName(version),
  ...["x64", "arm64"].flatMap((arch) => [linuxServerName(version, arch), `${linuxServerName(version, arch)}.sha256`]),
  webBundleName(version),
  ...["x64", "arm64"].map((arch) => linuxSignatureName(version, arch)),
];

/** 这个 tag 公开之前必须在上面的包：v<版本> 是上面那几个；老的单平台 tag（navi-mac-v… 等）只有它自己那一个。 */
export function requiredAssets(tag, file) {
  const version = /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
  const all = version ? releaseAssets(version) : null;
  return all?.includes(file) ? all : [file];
}
