// 前端产物的身份（docs/hub.md 5.1）：服务端、页面、构建、Hub 四边共用的名字和形状。
//
// 身份只描述 `web/dist` 里这次构建产出的文件（留给旧页面的旧分块不算），所以算它的结果**不进** `web/dist`（编进去就改了内容，指纹又对不上），
// 落在旁边的 `web/build-manifest.json`。页面在运行时才知道自己是哪一份：交出 `index.html` 的一方
// 盖一个 meta，和真人动作凭据同一个时机。算法在 `./web-build.ts`（要 node:crypto，不进页面）。

/** 构建产物身份文件，在 `web/` 下、`web/dist` 外。 */
export const WEB_BUILD_MANIFEST_FILE = "build-manifest.json";

/**
 * 页面文档里承载「这一份页面是哪份产物」的 meta 名。navi 交出的文档**一律**盖它：
 *   · 内容是指纹：这份页面就是那份产物；
 *   · 内容是空串：交出时认不出是哪份（正在构建、刚换了一代、没有构建身份）—— 之后接口报出任何指纹都算换过版；
 *   · 没有这个 meta：不是 navi 交的文档（vite 开发服务器），不比。
 */
export const WEB_HASH_META = "navi-web-hash";

export type WebBuildManifest = {
  /** 正式发布是 `x.y.z`，源码构建是 `dev+<短提交号>`，拿不到提交号时是 `dev`。只是给人看的标签。 */
  version: string;
  commit: string | null;
  /** 对齐的真正判据：`files` 按路径排序后再取一次 sha256。 */
  webHash: string;
  /** 这次构建产出的每个文件（`web/dist` 下的相对路径，`/` 分隔）→ 内容 sha256。 */
  files: Record<string, string>;
};

export const isWebHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
