// 走当前连接的请求只有这一个出口（api.ts 的 `call`），它把**整个正文读完**才交给调用点。
//
// 发出时领一张票（freshness.ts）；读完那一刻连接已经换了，结果一律作废：成功、失败、离线、断网都不交，调用点
// 拿到的只有 StaleConnectionError。只在响应头到达时核对不够：头到了、正文还在路上时换了连接，读完的旧结果照样
// 会被调用点写进新连接的缓存（审查第 2 轮实测：旧电脑上新建的项目在换到 Hub 之后冒了出来）。交付之后调用点
// 同步写状态，中间插不进别的事件，所以「交付时还是这一代」就是「写进去的是这一代的」。
//
// 经 Hub 时本机不在线，Hub 对每一条转发的请求都回 503 `{ hubOffline }`。在这一处认出来：顶上那一句由撞上它的
// 请求点亮（比上次写进去的发得更晚才算数），调用点拿到的是一句能直接给人看的错，而不是把那段 JSON 当正文用。
//
// 经 Hub 时每个请求都带上「看的是哪一台电脑」的编号，也只在这一处加：调用点写的还是原来的路径，漏不掉。
//
// 不碰 store、不碰存储（由 api.ts 把它们接进来），scripts/test-hub-connection.mjs 拿假 fetch 直接跑它（所以本地
// import 带 .ts 后缀：node 直接跑源码时不补后缀）。
import { withHubMachine, type HubOfflineBody } from "@navi/shared/hub";
import { hubMachineProblemOf, hubOfflineOf, HubMachineError, HubOfflineError, type HubMachineProblem } from "./connection.ts";
import { claim, isCurrent, issueTicket, StaleConnectionError } from "./freshness.ts";

/** 后端回了非 2xx。消息优先取服务端写好的那句 `error`，弹窗里直接给人看；`body` 留着给调用点认标记。 */
export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, message: string, body: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

/** 非 2xx 的应答（正文已经读完）变成给人看的错。 */
export function failure(status: number, text: string): ApiError {
  let body: unknown = null;
  try { body = JSON.parse(text); } catch { /* 不是 JSON：原文照给 */ }
  const said = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  return new ApiError(status, typeof said === "string" && said ? said : `${status} ${text}`, body);
}

/** 应答里用得到的那几样。 */
export interface Reply { status: number; ok: boolean; text(): Promise<string> }

/**
 * 限时读完一条：`head` 内要有回音，之后 `body` 内要读完正文。头到了、正文再也不来，跟没有回音一样得放手；长会话的正文
 * 在慢的网上要走一阵，两段分开给。
 */
export async function answerWithin(head: number, body: number, send: (signal: AbortSignal) => Promise<Reply>): Promise<Reply> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const within = <T>(ms: number, work: Promise<T>): Promise<T> => Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => { abort.abort(); reject(new TypeError("Network request timed out")); }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
  const reply = await within(head, send(abort.signal));
  const text = await within(body, reply.text());
  return { status: reply.status, ok: reply.ok, text: async () => text };
}

/** `brief` = 当场就该有回音的写，等不到就不等了；别的写可能真要很久，掐断了反而不知道做没做成。 */
export type CallInit = RequestInit & { brief?: boolean };

export interface CallDeps {
  fetch: (url: string, init: CallInit) => Promise<Reply>;
  /** 当前连接的地址；没配置时抛错。 */
  base: () => string;
  authHeader: () => Record<string, string>;
  /** 经 Hub 看的是哪一台的编号；直连、或者 Hub 不分台数时是 null。该选还没选时抛错，请求就不发。 */
  machineId: () => string | null;
  /** 离线那一句里要不要点名：名下有好几台时是当前这台的名字，否则 null。 */
  machineName: () => string | null;
  onHubOffline: (body: HubOfflineBody) => void;
  /** Hub 说带的编号对不上（解绑了），或者名下有好几台而这一条没带编号。 */
  onMachineProblem: (problem: HubMachineProblem) => void;
}

export function createCall(deps: CallDeps) {
  return async function call<T = any>(path: string, init?: CallInit, read: "json" | "text" = "json"): Promise<T> {
    const url = withHubMachine(`${deps.base()}/api${path}`, deps.machineId());
    const ticket = issueTicket();
    let status: number;
    let ok: boolean;
    let text: string;
    try {
      const r = await deps.fetch(url, {
        ...init,
        headers: { "content-type": "application/json", ...deps.authHeader(), ...(init?.headers ?? {}) },
      });
      ({ status, ok } = r);
      text = await r.text();
    } catch (error) {
      if (!isCurrent(ticket)) throw new StaleConnectionError();
      throw error;
    }
    if (!isCurrent(ticket)) throw new StaleConnectionError(ok);
    if (status === 503) {
      let parsed: unknown = null;
      try { parsed = JSON.parse(text); } catch { /* 不是 Hub 的离线应答 */ }
      const offline = hubOfflineOf(status, parsed);
      if (offline) {
        if (claim("hub", ticket)) deps.onHubOffline(offline);
        throw new HubOfflineError(offline, deps.machineName());
      }
    }
    if (!ok) {
      const error = failure(status, text);
      const problem = hubMachineProblemOf(status, error.body);
      if (!problem) throw error;
      if (claim("machines", ticket)) deps.onMachineProblem(problem);
      throw new HubMachineError(problem);
    }
    return (read === "text" ? text : JSON.parse(text)) as T;
  };
}
