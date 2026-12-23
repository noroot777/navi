// 经 Hub 打开时的附件/证据目录（lib/resourceRoots.ts）。身份状态是 Hub 答的，不带目录，得问工作台那台本机。
//
// 它不拦工作台：那台不在线时工作台照常开画（页顶那句「不在线」、换一台都在里面），连回来再问，图跟着出来。
// 什么时候问，看 hubPresence 报的在不在线；掉过线就重问一次，那台可能换过数据目录。
import type { AuthState } from "@navi/shared";
import { authApi } from "../lib/authApi.ts";
import { ApiError } from "../lib/apiClient.ts";
import { setResourceRoots } from "../lib/resourceRoots.ts";
import { hubPresence, subscribeHubPresence } from "./hubPresence.ts";

/** 在线时开画前最多等它这么久：等得到，图和字一起出来；等不到就先画。 */
const FIRST_PAINT_WAIT_MS = 3_000;
const RETRY_MS = 5_000;

/** 这一页是工作台（不是 Hub 自己那几页），用得上目录。 */
let wanted = false;
let loaded = false;
let loading: Promise<void> | null = null;
let retry: number | null = null;

function load(): Promise<void> {
  if (loading) return loading;
  if (retry !== null) window.clearTimeout(retry);
  retry = null;
  const mine: Promise<void> = authApi.resourceRoots().then(
    (roots) => {
      if (loading !== mine) return;
      loaded = true;
      setResourceRoots(roots);
    },
    (reason: unknown) => {
      if (loading !== mine) return;
      const status = reason instanceof ApiError ? reason.status : 0;
      // 那台还是老版本，没有这条接口：没有目录可给，别再问。
      if (status === 404) loaded = true;
      // 转发断了、那台刚起来还没好：过一会儿再问。没登录、没说清是哪台这类等不好，等下一次在线变化。
      else if (status === 0 || status >= 500) retry = window.setTimeout(() => { retry = null; follow(); }, RETRY_MS);
    },
  ).finally(() => { if (loading === mine) loading = null; });
  loading = mine;
  return mine;
}

function follow(): void {
  const presence = hubPresence();
  if (!wanted || !presence) return;
  if (!presence.online || presence.pick !== "ok") {
    loaded = false;
    loading = null;
    return;
  }
  if (!loaded && retry === null) void load();
}

subscribeHubPresence(follow);

/** 身份状态到了、工作台开画之前（AuthGate）。不抛：问不到就先画，`follow` 接着问。 */
export async function prepareHubResourceRoots(state: AuthState): Promise<void> {
  wanted = !!state.user && state.hub?.pick === "ok";
  if (!wanted || loaded || !state.hub?.online) return;
  await Promise.race([load(), new Promise<void>((resolve) => window.setTimeout(resolve, FIRST_PAINT_WAIT_MS))]);
}
