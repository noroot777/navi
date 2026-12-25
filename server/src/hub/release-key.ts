// 前端产物和 Linux 服务器版的发布签名公钥（docs/hub.md 5.2、10.6）。
//
// 一把专门的 ed25519 密钥：私钥只在发布流水线的 secret 里（`NAVI_WEB_RELEASE_SIGNING_KEY`，release.yml 的
// publish 那一步打 `navi-web-<版本>.tar.gz` 时签 manifest.json，见 desktop/linux/scripts/cloud-workflow.mjs 的
// publishBundle；生成、保管、换钥见 docs/hub-deploy.md「发布签名密钥」），公钥编在这里。Linux 服务器版的 `.sig`
// 也是它签的，Hub 在网页上更新自己时验（program-package.ts）。它不复用 Sparkle 或
// Windows 的签名密钥：用途不同，泄露的后果也不同 —— 这把一丢，拿到它的人能让每台 Hub 把他的代码当成官方
// 前端发给所有浏览器、把 Hub 更新成他的程序，所以换钥就是改这一行（旧的挪进下面的退役清单）、发一版 Hub。
//
// `NAVI_HUB_RELEASE_PUBKEY` 能换掉它，给回归测试和自己出发布包的人用（SPKI DER 的 base64）。能改 Hub 进程
// 环境变量的人本来就拥有这台 Hub，给他一个开关不削弱任何东西。
export const OFFICIAL_RELEASE_PUBLIC_KEY = "MCowBQYDK2VwAyEAEx9EXvZctrNBp0yWPAv3mENYkk0E0h7ZerVa4bsNqK4=";

// 换下来的历史公钥，一代一行（新的往前插）。Hub 不认它们：这份清单只给发布流水线挑「预置哪几个历史前端」用 ——
// 那边看到退役钥匙签的历史包，就知道到了换钥那条线，从它往前一律不预置（desktop/linux/scripts/cloud-workflow.mjs
// 的 presetGeneration）；哪一代都验不过的照旧停下，那是被改过或者来路不明。换钥步骤见 docs/hub-deploy.md「换钥」。
export const RETIRED_RELEASE_PUBLIC_KEYS: readonly string[] = [];

export const releasePublicKey = (): string => process.env.NAVI_HUB_RELEASE_PUBKEY?.trim() || OFFICIAL_RELEASE_PUBLIC_KEY;

/** 官方前端产物的下载地址前缀：`<前缀>/v<版本>/navi-web-<版本>.tar.gz`。Hub 设置里能换成镜像（5.3）。 */
export const DEFAULT_WEB_DOWNLOAD_BASE = "https://github.com/noroot777/navi/releases/download";

export const webBundleUrl = (base: string, version: string): string =>
  `${base.replace(/\/+$/, "")}/v${version}/navi-web-${version}.tar.gz`;
