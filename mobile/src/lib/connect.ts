// 连上一台 Navi 的那几步：找到它 → 看它怎么认人 → 拿到凭证。界面（app/connect.tsx）只画走到哪一步。
//
// **先不带 key 问清这个地址是什么，再决定 key 能不能发**：key 发出去就收不回来，所以人填 key 的那一格是问清
// 之后才出现的，公网明文的 Hub 走不到那一步（docs/hub.md 6.5）。
//
// 不碰存储、不碰界面，接口由外面接进来，scripts/test-connect.mjs 直接跑（所以本地 import 带 .ts 后缀）。
import type { AuthState, PairTicket } from "@navi/shared/multiuser";
import { isLoopbackHost, isPrivateHost, isTailscaleHost, unreachableText, type Address } from "./address.ts";
import { hubUrlProblem, kindOfState, type ConnectionKind } from "./connection.ts";
import { ApiError } from "./request.ts";

export interface ConnectApi {
  authState: (url: string, key: string) => Promise<AuthState>;
  pairOpen: (url: string) => Promise<PairTicket>;
  pairRedeem: (url: string, code: string) => Promise<{ token: string }>;
}

/** 这一处要填哪一种 key：Hub 上的、多人模式那台上的，还是自用那台的访问密钥。 */
export type KeyAsk = "hub" | "user" | "access";

export type ConnectStep =
  | { kind: "connected"; url: string; credential: string; via: ConnectionKind }
  | { kind: "key"; url: string; ask: KeyAsk }
  | { kind: "pair"; url: string; ticket: PairTicket };

/** 消息直接给人看。 */
export class ConnectError extends Error {}

/** 局域网地址头一次访问时，iOS 弹「允许访问本地网络」，点之前的请求一律当场失败：给人点一下的时间。 */
const LAN_PATIENCE_MS = 8_000;
const LAN_RETRY_MS = 1_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const looksLikeNavi = (state: unknown): state is AuthState =>
  !!state && typeof state === "object" && ["single", "multi"].includes((state as AuthState).mode);

/** 几个地址一起试，谁先答得像 Navi 就是谁。 */
async function find(api: ConnectApi, urls: readonly string[], patience: number): Promise<{ url: string; state: AuthState }> {
  const until = Date.now() + patience;
  for (;;) {
    let answered: string | null = null;
    try {
      return await Promise.any(urls.map(async (url) => {
        let state: unknown;
        try {
          state = await api.authState(url, "");
        } catch (error) {
          // 有应答、但不是 2xx 或者不是 JSON：那里跑着别的东西。
          if (error instanceof ApiError || error instanceof SyntaxError) answered = url;
          throw error;
        }
        if (looksLikeNavi(state)) return { url, state };
        answered = url;
        throw new Error("not navi");
      }));
    } catch {
      if (answered) throw new ConnectError("这个地址上跑着的不是 Navi，检查一下地址和端口");
      if (Date.now() >= until) throw new ConnectError(unreachableText(urls[urls.length - 1]!));
      await sleep(LAN_RETRY_MS);
    }
  }
}

const isLan = (url: string): boolean => {
  const { hostname } = new URL(url);
  return isPrivateHost(hostname) && !isLoopbackHost(hostname) && !isTailscaleHost(hostname);
};

/** 带着 key 问回来的状态，算不算它认了这把 key。 */
function accepts(state: AuthState, ask: KeyAsk): boolean {
  if (ask === "access") return state.mode !== "multi" && !state.needsAccessKey;
  return state.mode === "multi" && !!state.user && (ask !== "hub" || kindOfState(state) === "hub");
}

/** 填了地址（或者扫到了码）。`saved` 是眼下存着的那条连接：还是它、凭证也还认，就不重新配对。 */
export async function knock(
  api: ConnectApi,
  address: Address,
  saved: { url: string; key: string } | null,
  patience = LAN_PATIENCE_MS,
): Promise<ConnectStep> {
  const { url, state } = await find(api, address.urls, address.urls.some(isLan) ? patience : 0);
  const via = kindOfState(state);
  if (via === "hub") {
    const problem = hubUrlProblem(url);
    if (problem) throw new ConnectError(problem);
  }
  if (state.needsSetup) throw new ConnectError("这台 Navi 还没设置好，先在电脑上打开它走完首次设置");
  const ask: KeyAsk = via === "hub" ? "hub" : state.mode === "multi" ? "user" : "access";
  if (ask === "access" && !state.needsAccessKey) return { kind: "connected", url, credential: "", via };
  if (saved?.key && saved.url === url && accepts(await api.authState(url, saved.key), ask)) {
    return { kind: "connected", url, credential: saved.key, via };
  }
  if (ask !== "access") return { kind: "key", url, ask };
  if (address.pairCode) {
    // 码用过了或过期了：退回到递申请，在电脑上点一下一样进得来。
    const redeemed = await api.pairRedeem(url, address.pairCode).catch(() => null);
    if (redeemed) return { kind: "connected", url, credential: redeemed.token, via };
  }
  return { kind: "pair", url, ticket: await api.pairOpen(url) };
}

const WRONG_KEY: Record<KeyAsk, string> = {
  hub: "这把 key 不对，可能已被重置或停用，找 Hub 的管理员重发",
  user: "这把 key 不对，可能已被重置或停用，找管理员重发",
  access: "访问密钥不对，可能已被重新生成",
};

/** 填了 key。 */
export async function submitKey(api: ConnectApi, url: string, ask: KeyAsk, key: string): Promise<ConnectStep> {
  if (ask === "hub") {
    const problem = hubUrlProblem(url);
    if (problem) throw new ConnectError(problem);
  }
  let state: AuthState;
  try {
    state = await api.authState(url, key);
  } catch {
    throw new ConnectError(unreachableText(url));
  }
  if (!accepts(state, ask)) throw new ConnectError(WRONG_KEY[ask]);
  return { kind: "connected", url, credential: key, via: kindOfState(state) };
}

/** 公网上的 http：key 会明文过去。Hub 直接拒（hubUrlProblem），直连的那种照样让连，但要说。 */
export const sendsInClear = (url: string): boolean => {
  const { protocol, hostname } = new URL(url);
  return protocol === "http:" && !isPrivateHost(hostname);
};
