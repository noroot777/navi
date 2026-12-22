// 手机怎么连到 Navi：直连本机（局域网 / Tailscale），或者连到 Hub、由 Hub 转给自己那台本机（docs/hub.md 6.5）。
//
// 两种连法发出去的请求一模一样（`<地址>/api/…` + `Authorization: Bearer <key>`），差别只在三处：
//   · Hub 在公网上，key 要过公网，所以地址必须是 https（只有回环和内网地址放过，给自己搭的测试 Hub 用）；
//   · 本机不在线时 Hub 回 503 `{ hubOffline }`，要说成「你的 Navi 不在线」，不是笼统的连接失败；
//   · 填的地址和选的连法对不上时，按地址实际是什么来说。
// 这里只放纯函数，scripts/test-hub-connection.mjs 直接跑它们。
import type { HubMachineErrorBody, HubOfflineBody } from "@navi/shared/hub";

export type ConnectionKind = "direct" | "hub";

export const isConnectionKind = (value: unknown): value is ConnectionKind => value === "direct" || value === "hub";

/** 回环、私有网段、Tailscale（100.64/10）、`.local`：这些地址上的明文不出这张网。 */
function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h === "::1") return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}

/** Hub 地址能不能拿来发 key：不能时回一句给人看的原因。 */
export function hubUrlProblem(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "地址需以 https:// 开头";
  }
  if (parsed.protocol === "https:") return null;
  if (parsed.protocol === "http:" && isPrivateHost(parsed.hostname)) return null;
  return "Hub 地址要用 https://：你的 key 会经公网发过去";
}

/** `/api/auth/state` 说的这台是什么：Hub（多人 + 各自电脑上干活）就是 `hub`，其余都是直连的 Navi。 */
export function kindOfState(state: { mode: string; workplace?: string }): ConnectionKind {
  return state.mode === "multi" && state.workplace === "local" ? "hub" : "direct";
}

/** 经 Hub 时本机不在线的那个 503。别的 503（直连的本机还在启动、中间代理挂了）都不是它。 */
export function hubOfflineOf(status: number, body: unknown): HubOfflineBody | null {
  if (status !== 503 || !body || typeof body !== "object") return null;
  const b = body as Partial<HubOfflineBody>;
  if (b.hubOffline !== true) return null;
  const seen = b.lastSeen && typeof b.lastSeen === "object" && typeof b.lastSeen.at === "string" ? b.lastSeen : null;
  return {
    error: typeof b.error === "string" ? b.error : "",
    hubOffline: true,
    bound: b.bound !== false,
    lastSeen: seen ? { at: seen.at, version: typeof seen.version === "string" ? seen.version : null } : null,
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** 「12-21 16:07」，跨年才带年份。按手机本地时区。 */
export function formatSeenAt(iso: string, now: Date = new Date()): string | null {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const day = `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
  return at.getFullYear() === now.getFullYear() ? day : `${at.getFullYear()}-${day}`;
}

export const HOW_TO_BIND = "在 Hub 网页的「我的账号 → 绑定本机」拿一个绑定码，填进自己电脑上 Navi 的「设置 → Hub」";

/**
 * 顶上那一句。措辞同 Hub 的离线页（docs/hub.md 第 8 节），时间换成手机本地时区。`name` 只在名下有好几台时给：
 * 那时得说清是哪一台，只有一台就还是「你的 Navi」。
 */
export function hubOfflineText(body: HubOfflineBody, now: Date = new Date(), name: string | null = null): string {
  if (!body.bound) {
    return `你的账号还没绑定本机：${HOW_TO_BIND}`;
  }
  const at = body.lastSeen ? formatSeenAt(body.lastSeen.at, now) : null;
  const version = body.lastSeen?.version ? `（版本 ${body.lastSeen.version}）` : "";
  const seen = at ? `，上次在线是 ${at}${version}` : "";
  return name
    ? `「${name}」不在线${seen}。在那台电脑上打开 Navi，它会自动连回来`
    : `你的 Navi 不在线${seen}。在自己电脑上打开 Navi，它会自动连回来`;
}

/** 经 Hub 时本机不在线。消息就是顶上那一句，弹窗里直接用。 */
export class HubOfflineError extends Error {
  readonly body: HubOfflineBody;
  constructor(body: HubOfflineBody, name: string | null = null) {
    super(hubOfflineText(body, new Date(), name));
    this.name = "HubOfflineError";
    this.body = body;
  }
}

export type HubMachineProblem = HubMachineErrorBody["hubMachine"];

/** Hub 说「这个请求落不到哪一台」的那个 409。本机自己的 409（任务在跑、分支冲突）都不是它。 */
export function hubMachineProblemOf(status: number, body: unknown): HubMachineProblem | null {
  if (status !== 409 || !body || typeof body !== "object") return null;
  const kind = (body as Partial<HubMachineErrorBody>).hubMachine;
  return kind === "unspecified" || kind === "unknown" ? kind : null;
}

/** 这一条没发到任何一台电脑上。Hub 自己那句说的是网页（「刷新页面」「网址」），手机上换成手机的说法。 */
export class HubMachineError extends Error {
  readonly problem: HubMachineProblem;
  constructor(problem: HubMachineProblem) {
    super(problem === "unknown" ? "这台电脑已经从你的账号解绑，换一台再继续" : "先选一台电脑再继续");
    this.name = "HubMachineError";
    this.problem = problem;
  }
}
