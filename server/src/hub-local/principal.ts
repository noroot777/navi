// 经 Hub 进本机的请求是谁发的（docs/hub.md 6.2）：一种新的、可收回的凭证类别，不算本机直连。
//
// 做法与 auth/im-actor.ts 完全相同：身份绑在 **Request 对象本身**上（模块私有的 WeakMap），不看请求里的任何
// 字节。隧道上的每个请求由连接器（connector.ts）在 http2 server 上用 node-server 的 getRequestListener 现造
// Request，派发进 app.fetch 之前登记进这张表；外部请求的 Request 也是 node-server 现造的，不可能在这张表里，
// 所以头、cookie、URL、正文伪造不出这个身份。**不经回环再打一遍 HTTP**，否则它会被当成本机直连。
//
// 收回：解绑、关掉「允许经 Hub 访问」时连接器把会话关掉并从 live 里拿掉。身份闸（gate.ts）每个请求都核一次
// 「它来的那条会话还活着」，所以在途的请求和会话关掉前抢进来的请求一样被拒，不靠每条撤销路径记得顺手处理。
import type { Http2Session } from "node:http2";

export interface HubPrincipal {
  /** Hub 上的账号（握手时 Hub 回给本机的那一个，不是每个请求头里写的）。 */
  hubUserId: string;
  hubName: string;
  /** 这个请求来的那条隧道会话。 */
  session: Http2Session;
}

const principals = new WeakMap<object, HubPrincipal>();
const live = new WeakSet<Http2Session>();

/** 只给连接器用：派发前登记。 */
export function bindHubPrincipal(request: Request, principal: HubPrincipal): void {
  principals.set(request, principal);
}

export function hubPrincipalOf(request: Request): HubPrincipal | undefined {
  return principals.get(request);
}

export function markSessionLive(session: Http2Session): void {
  live.add(session);
}

export function retireSession(session: Http2Session): void {
  live.delete(session);
}

/** 这个请求来的那条会话此刻还算数：连接器没收回它，它自己也没关。 */
export const sessionStillLive = (principal: HubPrincipal): boolean =>
  live.has(principal.session) && !principal.session.destroyed && !principal.session.closed;
