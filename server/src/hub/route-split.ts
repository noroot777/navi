// Hub 这一侧的接口分流（docs/hub-routes.md 第 2 节）：哪些 `/api/*` Hub 自己处理、哪些整段转给登录用户的
// 本机、哪些经 Hub 一律不提供。
//
// **挡人的权威在本机**（hub.md 6.2）：本机对「经 Hub 来的请求」有自己的路由分类，没归类的过不了它的回归。
// 这里的名单只是为了在 Hub 上给出一句清楚的报错，而不是转过去让本机回一个看不懂的拒绝；漏了一条，本机
// 照样会拒。所以这里宁可短、写得出理由，不追求和本机那份逐条对齐。

/** Hub 自己处理的那一小段（账号、登录、Hub 自己的接口）：路由没认领的也不转发，回 404。 */
const HUB_OWNED = /^\/api\/(?:auth|users|hub)(?:\/|$)/;

type Unavailable = { pattern: RegExp; why: string };

/** 打开任务预览。配了预览域名就提供（preview-open.ts），没配才落到下面的名单里。 */
const PREVIEW_OPEN = /^\/api\/tasks\/[^/]+\/preview\/open\//;
export const isPreviewOpen = (path: string): boolean => PREVIEW_OPEN.test(path);

/** 经 Hub 不提供的。`why` 进报错原文。 */
const NOT_VIA_HUB: Unavailable[] = [
  { pattern: /^\/api\/(?:auth\/pair|remote-access)(?:\/|$)/, why: "本机自己的设备配对和访问密钥只在局域网里用" },
  { pattern: /^\/api\/auth\/project-invite\//, why: "Hub 上没有跨账号共享的项目" },
  { pattern: /^\/api\/projects\/[^/]+\/(?:members|invite)(?:\/|$)/, why: "Hub 上没有跨账号共享的项目" },
  { pattern: /^\/api\/(?:open-local|host\/pick-directory|ides)$/, why: "这是在你电脑屏幕上打开东西的接口" },
  { pattern: /^\/api\/tasks\/[^/]+\/file\/(?:openers|locate|reveal|open-in-ide|open)$/, why: "这是在你电脑屏幕上打开东西的接口" },
  { pattern: /^\/api\/(?:navi|ash)-mcp\/host-setup$/, why: "改本机 CLI 的配置要在本机上做" },
  { pattern: /^\/api\/(?:host|restart-impact|restart-freeze|runtime-handover)$/, why: "宿主机维护只在本机上做" },
  { pattern: /^\/api\/handoff(?:\/|$)/, why: "机器之间的接力不经 Hub" },
  { pattern: /^\/api\/tasks\/[^/]+\/remote-/, why: "机器之间的接力不经 Hub" },
  { pattern: /^\/api\/tasks\/[^/]+\/handoff(?:\/preflight)?$/, why: "机器之间的接力不经 Hub" },
  { pattern: /^\/api\/tasks\/[^/]+\/runtime\/computer\/activate$/, why: "这是在你电脑屏幕上打开东西的接口" },
  { pattern: /^\/api\/llm-providers\/[^/]+\/(?:convert|context-1m)\/v1(?:\/|$)/, why: "这是给本机 CLI 子进程用的中继" },
  { pattern: /^\/api\/hooks\/claude-monitor$/, why: "这是给本机 agent 用的钩子" },
  { pattern: PREVIEW_OPEN, why: "这台 Hub 没有配预览域名（管理员执行 navi hub set preview-url，见 docs/hub-deploy.md 第 10 节）" },
];

/** `/api` 之外经 Hub 不提供的页面路径。页面代码只从 Hub 的产物仓库出，这几条本机的页面一律不转。 */
const PAGES_NOT_VIA_HUB: Unavailable[] = [
  { pattern: /^\/preview(?:\/|$)/, why: "预览不在这个域名上打开，从任务里重新打开" },
  { pattern: /^\/mobile(?:\/|$)/, why: "手机直接用这个网址，或用手机 app 连接 Hub" },
  { pattern: /^\/review(?:\/|$)/, why: "待审视频只在本机上看" },
];

export type ApiRoute = { kind: "hub" } | { kind: "forward" } | { kind: "unavailable"; why: string };

/** 一条 Hub 的路由都没认领的 `/api/*` 该怎么办。 */
export function routeOfApi(path: string): ApiRoute {
  if (HUB_OWNED.test(path)) return { kind: "hub" };
  const hit = NOT_VIA_HUB.find((rule) => rule.pattern.test(path));
  return hit ? { kind: "unavailable", why: hit.why } : { kind: "forward" };
}

export function pageNotViaHub(path: string): string | null {
  return PAGES_NOT_VIA_HUB.find((rule) => rule.pattern.test(path))?.why ?? null;
}
