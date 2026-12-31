// hub 装配（assembly.ts）：这台只当入口 —— 账号、登录、页面、本机绑定、隧道和转发。项目和任务在各人本机上，
// 这里一个任务都没有，所以 boot-work.ts 那一整套（恢复、哨兵、验收门禁、回顾、调度器、飞书、CLI 探测、技能
// 预热）一样都不装，项目和任务的路由也不挂：谁都没认领的 `/api/*` 整段转给登录用户名下的那台本机
// （hub/forward-routes.ts），页面从产物仓库出（hub/web-pages.ts）。
import { Hono } from "hono";
import type { AssembledServer } from "./assembly.js";
import { instanceConfig } from "./auth/mode.js";
import { canSignIn, listUsers } from "./auth/store.js";
import { mountCoreRoutes } from "./routes-core.js";
import { currentWebBuild } from "./web-build.js";
import { onBindingsRevoked, revokeTunnelsOf } from "./hub/bindings.js";
import { seedBundledWeb, seedPackagedWebBuilds } from "./hub/bundled-web.js";
import { mountForwardCatchAll, mountForwardedHealth } from "./hub/forward-routes.js";
import { mountPageHost } from "./hub/page-host.js";
import { setHubPresenceProvider } from "./hub/presence.js";
import { PreviewHost } from "./hub/preview-host.js";
import { ProgramUpdater, mountHubProgramRoutes } from "./hub/program-update.js";
import { ApnsClient } from "./hub/push/apns.js";
import { PushDispatcher } from "./hub/push/dispatcher.js";
import { mountPushIntake } from "./hub/push/intake.js";
import { mountPushRoutes } from "./hub/push/routes.js";
import { startReleases } from "./hub/push/release.js";
import { dropMachineJobs, dropUserPush } from "./hub/push/store.js";
import { mountRelayAdminRoutes } from "./hub/relay/admin.js";
import { RelayHost } from "./hub/relay/host.js";
import { pruneRelay } from "./hub/relay/store.js";
import { pageNotViaHub } from "./hub/route-split.js";
import { mountHubMachineRoutes, mountHubRoutes } from "./hub/routes.js";
import { webDownloadBase } from "./hub/settings.js";
import { TunnelRegistry } from "./hub/tunnel-registry.js";
import { OfficialFetcher } from "./hub/web-fetch.js";
import { mountHubSpa } from "./hub/web-pages.js";
import { mountHubWebRoutes } from "./hub/web-routes.js";
import { WebStore, hubWebStoreDir } from "./hub/web-store.js";

/** 自带前端没收进来时多久再试一次。 */
const BUNDLED_RETRY_MS = 30_000;
/** 自编译产物多久清一次（判据本身在 web-store.ts prune）。 */
const PRUNE_EVERY_MS = 6 * 60 * 60_000;

export async function bootHub(): Promise<AssembledServer> {
  const { hubPublicUrl } = await instanceConfig();
  // init 必定写了它（hub/init.ts）。没有就验不了任何一次握手签名，起来也没用。
  if (!hubPublicUrl) throw new Error("这台 Hub 的库里没有公网地址（hubPublicUrl）：重跑 navi hub init --public-url https://<域名>");
  const store = new WebStore(hubWebStoreDir());
  let bundledHash = await seedBundledWeb(store);
  // 没收进来不固定成「没有」：仓库锁一直被占着、正在重新构建、还没构建，过一会儿都可能好了。收到就用，
  // 没登录的人那一页随之换成登录页，不用重启。
  if (!bundledHash) {
    const retry = setInterval(() => void seedBundledWeb(store, undefined, { quiet: true }).then((hash) => {
      if (!hash || bundledHash) return;
      bundledHash = hash;
      clearInterval(retry);
      console.log(`[navi] Hub：自带的前端收进来了（${hash.slice(0, 12)}）`);
    }), BUNDLED_RETRY_MS);
    retry.unref();
  }
  const registry = new TunnelRegistry({
    publicHost: new URL(hubPublicUrl).host,
    hasWeb: (webHash) => store.has(webHash),
    hubVersion: currentWebBuild()?.version ?? null,
  });
  store.onChange(() => registry.syncAll());
  const previewHost = new PreviewHost(registry, hubPublicUrl);
  setHubPresenceProvider((userId, machineId) => registry.presence(userId, machineId));
  const fetcher = new OfficialFetcher(store, webDownloadBase);

  const api = new Hono();
  mountForwardedHealth(api, registry);
  // 停用账号：他名下全部本机的隧道当场断开，登记的手机删掉（这里没有他的任务和日程可停）。
  mountCoreRoutes(api, { onSuspend: async (userId) => { await revokeTunnelsOf(userId); await dropUserPush(userId); return {}; } });
  mountHubRoutes(api, registry, () => ({ tunnels: registry.count(), builds: store.list().length }));
  mountHubWebRoutes(api, store);
  // 直接发的和替别的 Hub 转发的共用一套连接。
  const apns = new ApnsClient();
  const push = new PushDispatcher(apns);
  const relayHost = new RelayHost(apns, hubPublicUrl);
  mountPushRoutes(api, push);
  mountRelayAdminRoutes(api);
  // 解绑、换绑之后排着的本来就发不出去（push/dispatcher.ts standing），这里让内容早点从库里消失。
  onBindingsRevoked((fingerprints) => void dropMachineJobs(fingerprints)
    .catch((error) => console.warn(`[navi] Hub 推送：没清掉解绑电脑排着的通知（${(error as Error).message}）`)));
  const program = new ProgramUpdater(webDownloadBase);
  mountHubProgramRoutes(api, program);
  mountForwardCatchAll(api, registry);
  console.log("[navi] Hub：这台只当入口，项目和任务在各人自己的电脑上");
  return {
    api,
    // 预览域名、推送中转的域名整个在这里分流出去，后面的一样都碰不到（hub/preview-host.ts、hub/relay/host.ts）。
    // Hub 自己处理的接口不发 `x-navi-web-hash`：那个头说的是「本机此刻是哪份前端」，由本机自己带、Hub 原样
    // 转（docs/hub.md 5.1 第 4 条）。Hub 自己也盖一份的话，页面会拿 Hub 自带那份去和本机的比，平白提示刷新。
    outer: (app) => {
      previewHost.mount(app);
      relayHost.mount(app);
      mountPageHost(app, registry);
    },
    wrapAuthGate: (gate) => gate,
    beforeAuth() {},
    afterAuth() {},
    pages(app) {
      mountHubMachineRoutes(app);
      mountPushIntake(app, push);
      // 本机的这几种页面不转：页面代码只从 Hub 的产物仓库出（docs/hub.md 第 3 节）。
      app.all("*", async (c, next) => {
        const why = pageNotViaHub(new URL(c.req.url).pathname);
        return why ? c.text(`经 Hub 访问时不提供：${why}`, 404) : next();
      });
    },
    spa(app) {
      mountHubSpa(app, {
        store, registry, fetcher, bundledHash: () => bundledHash,
        admins: async () => (await listUsers()).filter((row) => row.role === "admin" && canSignIn(row)).map((row) => row.name),
      });
    },
    upgrades(server) {
      server.on("upgrade", (req, socket, head) => {
        const raw = socket as import("node:net").Socket;
        void previewHost.handleUpgrade(req, raw, head).then((handled) => {
          if (!handled && !relayHost.handleUpgrade(req, raw) && !registry.handleUpgrade(req, raw, head)) raw.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
        }).catch((error) => {
          console.warn(`[navi] Hub：处理升级请求出错：${(error as Error).message}`);
          raw.destroy();
        });
      });
    },
    async afterListen() {
      await seedPackagedWebBuilds(store);
      // 清理可以晚一点：这一次没清成（仓库锁一直被占着、磁盘出错）只记一笔，下一轮再清，不拦着 Hub 起来。
      const prune = async () => {
        try {
          const removed = await store.prune();
          if (removed.length) console.log(`[navi] Hub：清掉了 ${removed.length} 份 30 天没人用的自编译前端`);
        } catch (error) {
          console.warn(`[navi] Hub：这一轮没清成自编译前端，下一轮再试：${(error as Error).message}`);
        }
        await pruneRelay().catch((error: Error) => console.warn(`[navi] 推送中转：没清掉过期的登记（${error.message}）`));
      };
      void prune();
      push.kick();
      startReleases();
      setInterval(() => void prune(), PRUNE_EVERY_MS).unref();
      // 排在最后：这个函数一返回，main.ts 就放请求进来。
      program.settle();
    },
  };
}
