// 两种装配（assembly.ts）都挂的那一份 /api：登录与会话、首启向导、账号管理、health。
// 其余接口只有 work 装配挂（routes.ts）；Hub 以后把它们整段转给各人本机（docs/hub-routes.md）。
import type { Hono } from "hono";
import { now } from "./util.js";
import { previousResidualLockPublic } from "./singleton.js";
import { CODE_DIR, DATA_DIR } from "./paths.js";
import { DESKTOP_APP, LOCAL_ONLY } from "./local-only.js";
import { INSTANCE_ID } from "./instance-binding.js";
import { instanceTag } from "./instance-tag.js";
import { windowPort } from "./window-port.js";
import { isLocalDirect } from "./auth/remote-access.js";
import { currentWebBuild } from "./web-build.js";
import { mountAuthRoutes } from "./auth/routes.js";
import { mountUserRoutes, type UserRouteHooks } from "./auth/user-routes.js";

/**
 * 两种装配各自补进来的东西。health 里只有 work 装配才有的几段：飞书长连接、重启冻结 —— Hub 两样都不做，
 * 就不报。停用账号时要收拾什么也按装配给（user-routes.ts）。
 */
export type CoreExtras = UserRouteHooks & {
  feishu?: () => unknown;
  freeze?: () => unknown;
  /** 本机连的 Hub（hub-local/connector.ts），只有 work 装配有：Hub 自己不连 Hub。 */
  hub?: () => unknown;
};

export function mountCoreRoutes(api: Hono, extras: CoreExtras = {}): void {
  // 认证 / 首启向导 / 用户与项目成员。挂在最前:它们里有几条是**闸外**的公开端点
  // (见 auth/middleware.ts 的 PUBLIC 清单),前端得先问出「什么模式、我是谁」。
  mountAuthRoutes(api);
  mountUserRoutes(api, { onSuspend: extras.onSuspend });

  // ── health ───────────────────────────────────────────────────────────────
  // `pid` 是给 scripts/restart.mjs 认人用的:它重启完要确认「端口上应答的是我刚起的
  // 那个进程」,而不是「端口上有人应答」。少了这个字段,旧进程没被杀掉时(容器里没有
  // lsof/ss 就会这样)整条重启会安静地失败成一句「✓ 已就绪」。
  //
  // `previousResidualLock` 是「启动时发现上一轮的锁还在」这件事(启动时算一次,常量
  // 开销)。放在 health 上是因为**人只在重启那一刻关心它**:scripts/restart.mjs 确认就绪
  // 时顺手把它打出来,用户不必再去 /tmp 日志 + 系统日志里拼「上次为什么停」。
  //
  // 它走的是 `publicExitSummary` 白名单投影,**不是**内部那条全量记录:这个端点免登录
  // (见 auth/middleware.ts 的放行名单,多人模式同样放行),而全量记录的 `note` 在 PID
  // 被复用时会带上那个进程的完整命令行 —— 第 1 轮审查实测过未登录请求能从这里读到
  // 命令行里的密钥。要多公开一个字段,去 publicExitSummary 里显式加。
  api.get("/health", (c) => c.json({
    ok: true,
    ts: now(),
    pid: process.pid,
    previousResidualLock: previousResidualLockPublic(),
    // 飞书长连接连没连上（只这一档，不带应用标识与错误原文：这个端点免登录）。
    feishu: extras.feishu?.(),
    // 服务此刻是不是冻着（准备重启 / 换运行时）：页面上那句「服务正在准备重启」开页时从这里取，之后跟 `service.freeze` 事件。
    freeze: extras.freeze?.(),
    // 「端口上这份是谁」：数据根和代码根。mac app 靠它认出 :4317 上是不是它自己起的那份（别的
    // navi —— 比如仓库里的开发实例 —— 占着时不能悄悄连上去当成自己的）。路径只答本机直连：
    // 这个端点免登录，别的机器不该从这里读到这台机器的目录结构。
    // `id` 是这个进程的实例号：认过人的窗口拿它给页面请求打上记号，换了人的那一份据此拒收
    // （instance-binding.ts）。
    // `desktop`：是不是 Navi.app 起的那一份（local-only.ts）—— app 认自家只看它，不看 `localOnly`：
    // 用户放开别的设备访问之后 `localOnly` 是 false，服务照样是 app 那份。
    // `tag`：这份 Navi 跨重启不变的指纹（instance-tag.ts），app 收到 navi:// 链接时拿它认链接是不是冲着自己这份来的。
    // `windowPort` 是 mac app 窗口专用、真正监听上了的那个端口（window-port.ts），没有就是 null。
    // `version`、`webHash`：这台服务此刻交出去的是哪份前端（web-build.ts），没有构建身份时都是 null。
    // `hub`：这台本机连的 Hub —— 地址、隧道状态、出错原因原文、Hub 上有没有这份前端（docs/hub.md 第 8 节）；
    // 没绑定是 null。经 Hub 来的请求不算本机直连，读不到这一段。
    ...(isLocalDirect(c) ? { instance: { id: INSTANCE_ID, dataDir: DATA_DIR, codeDir: CODE_DIR, localOnly: LOCAL_ONLY,
      desktop: DESKTOP_APP, tag: instanceTag(), windowPort: windowPort(), ...instanceWebBuild(),
      ...(extras.hub ? { hub: extras.hub() } : {}) } } : {}),
  }));
}

function instanceWebBuild(): { version: string | null; webHash: string | null } {
  const build = currentWebBuild();
  return { version: build?.version ?? null, webHash: build?.webHash ?? null };
}
