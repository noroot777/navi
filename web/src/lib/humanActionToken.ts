// 真人专属动作的页面凭据（服务端那一侧与能力边界:server/src/auth/human-action-token.ts）。
//
// 凭据随**页面文档**下发（`<meta name="navi-human-action-token">`），发那几个只有用户按得动
// 的开关时带在头上。服务端用一次就烧掉，并在响应头里给回下一份 —— 所以这里要把它存住、
// 按响应轮换，不能每次都去读那个 meta（第二次读到的还是已经烧掉的那一份，开关就按不动了）。
//
// ## 轮换挂在**响应观察**上,不挂在「成功返回」上（第 5 轮审查 N2）
//
// 上一版是 `humanAction()` 自己从**响应体**里取 `nextHumanActionToken`,于是只有 2xx 才换得
// 到下一份:一次业务拒绝（400/409）或异常（500）之后,凭据已经被闸烧掉、页面手里还攥着那
// 串废号,同一个页面的下一次点击必然 403「需要页面凭据」,而那句话读起来像是开关坏了。
// 现在服务端改成由闸统一在响应头上发（不分状态码）,这边也相应改成**看每一个响应**:凡是带
// 着那个头的就换上,不管请求成不成、也不管它是从哪条路发出去的 —— 漏一处的可能性没有了。
//
// ## 凭据对不上时自己换一份（不让用户去刷新页面）
//
// 凭据活 24 小时、服务重启整批作废,而桌面版的窗口一开就是好几天:页面早上还按得动,第二天
// 再点同一个开关就 403 —— 用户什么都没做错（2026-11-29 实测:Mac 窗口开了 38 小时,删一段会话
// 消息被拒）。服务端给的恢复路径本来就是「重新取一份页面文档」,所以这里替用户走这一步:取一份
// 文档、读出上面那份新凭据、重发一次。这不放宽闸 —— 能取文档的本来就拿得到凭据（能力边界见
// server/src/auth/human-action-token.ts）。只重发一次:新凭据还被拒就不是过期的事,原话交给页面。
import {
  HUMAN_ACTION_TOKEN_HEADER, HUMAN_ACTION_TOKEN_META, HUMAN_ACTION_TOKEN_NEXT_HEADER, HUMAN_ACTION_TOKEN_REFUSED_CODE,
} from "@navi/shared";
import { ApiError, observeResponses, request } from "./apiClient.ts";
import { pageUrl } from "./hubMachine.ts";

let current: string | null = null;

function fromDocument(doc: Document | undefined = typeof document === "undefined" ? undefined : document): string | null {
  const meta = doc?.querySelector(`meta[name="${HUMAN_ACTION_TOKEN_META}"]`);
  return meta?.getAttribute("content")?.trim() || null;
}

/**
 * 换一份凭据最多等多久。它跑在全页共用的那条队里,挂住一次后面每个真人动作都跟着等 ——
 * 所以必须有界:到点就放弃,把原来那条 403 交给页面(它带着「重新加载页面」入口)。
 */
const REFRESH_TIMEOUT_MS = 5_000;

/** 重新取一份页面文档,换上它带的那份凭据。取不到就保持原样,让那条 403 原样交给页面。 */
async function refreshFromServer(): Promise<boolean> {
  // 时限盖住取文档和读正文两段:响应头到了、正文迟迟不完的连接同样会挂住队列。
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), REFRESH_TIMEOUT_MS);
  try {
    const response = await fetch(pageUrl(import.meta.env.BASE_URL), {
      cache: "no-store", headers: { accept: "text/html" }, signal: abort.signal,
    });
    if (!response.ok) return false;
    const token = fromDocument(new DOMParser().parseFromString(await response.text(), "text/html"));
    if (!token) return false;
    current = token;
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function tokenRefused(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403
    && typeof error.body === "object" && error.body !== null
    && (error.body as { code?: unknown }).code === HUMAN_ACTION_TOKEN_REFUSED_CODE;
}

/** 这次页面加载拿到的那一份（第一次调用时从文档里读走）。 */
export function humanActionToken(): string | null {
  if (current === null) current = fromDocument();
  return current;
}

/** 服务端在响应里给回的下一份。拿到就换上。 */
export function rotateHumanActionToken(next: string | null | undefined): void {
  current = next ?? null;
}

// 每一个响应都看一眼:带着「下一份凭据」的就换上。**不看状态码** —— 闸是在烧掉之后发的,
// 业务拒绝和异常那几条路径同样烧掉了手里这一份(理由见文件头与 HUMAN_ACTION_TOKEN_NEXT_HEADER)。
observeResponses((response) => {
  const next = response.headers.get(HUMAN_ACTION_TOKEN_NEXT_HEADER);
  if (next) rotateHumanActionToken(next);
});

/**
 * 真人动作的请求头。拿不出凭据时**不编一个** —— 让服务端按「拿不出来就是拒绝」回 403,
 * 前端据此提示刷新页面。编一个假的只会把一句准确的错误换成一句看不懂的。
 */
export function humanActionHeaders(): Record<string, string> {
  const token = humanActionToken();
  return token ? { [HUMAN_ACTION_TOKEN_HEADER]: token } : {};
}

/**
 * 这类动作**排成一条队**。
 *
 * 凭据是一次性的:两个真人动作同时发出去,两边带的是同一串,后到的那个必然 403（第 5 轮
 * 审查 N2 的后半段）。这不是「并发没优化好」,而是协议上就不允许并发 —— 所以在这里串起来:
 * 后一个等前一个的响应（也就是等那一份新凭据）再发。前一个失败也照样往下走,它只是让下一个
 * 等一等,不是把队堵死。
 */
let queue: Promise<unknown> = Promise.resolve();

/**
 * 发一个真人专属动作:带上凭据、排进那条队。下一份凭据由响应观察那一段换上（见文件头）——
 * 这里**不**读响应体:续发是闸的事,不是各条路由的事。
 */
export function humanAction<T>(path: string, init?: RequestInit): Promise<T> {
  const attempt = () => request<T>(path, {
    ...init,
    headers: { ...(init?.headers as Record<string, string> | undefined), ...humanActionHeaders() },
  });
  // 重发也在队里:换来的那份同样是一次性的,不能让排在后面的动作抢先用掉。
  const send = () => attempt().catch(async (error: unknown) => {
    if (tokenRefused(error) && await refreshFromServer()) return attempt();
    throw error;
  });
  const result = queue.then(send, send);
  // 队列自己不许带着错误往下传,否则一次失败会把后面每一个都变成 rejected。
  queue = result.then(() => undefined, () => undefined);
  return result;
}
