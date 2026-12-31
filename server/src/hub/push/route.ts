// 通知从哪条路出去（docs/hub.md 17.2）：配了自己的密钥就直接发给苹果，不然经推送中转，管理员也可以把中转关掉。
//
// 说的是两件事：`currentRoute` 是此刻该走哪条，手机据此登记；`exitOf` 是某一份登记发得出去吗。换了路以后，照老路登记的在手机换过来
// 之前接着用老路发，发得出去就发。
import type { PushDeviceView } from "@navi/shared/hub-push";
import { DEFAULT_PUSH_RELAY } from "@navi/shared/push-relay";
import { IS_PREVIEW_INSTANCE } from "../../preview-instance.js";
import { readPushKey, type PushKey } from "./key.js";
import { callRelay, explainRelay, type RelayOutcome } from "./relay-client.js";
import { liveDevicesOf, readState, writeState, type DeviceRow } from "./store.js";

export class RelaySettingError extends Error {}

/** `url` 空串 = 用缺省的：缺省的换了地址，跟着换。 */
type RelaySetting = { enabled: boolean; url: string };

async function relaySetting(): Promise<RelaySetting> {
  return await readState<RelaySetting>("relay") ?? { enabled: true, url: "" };
}

export async function relayInUse(): Promise<{ enabled: boolean; url: string; isDefault: boolean }> {
  const { enabled, url } = await relaySetting();
  return { enabled, url: url || DEFAULT_PUSH_RELAY, isDefault: !url };
}

function normalizeRelayUrl(input: string): string {
  const text = input.trim();
  if (!text) return "";
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new RelaySettingError(`不是合法的地址：${text}`);
  }
  if (url.protocol !== "https:") throw new RelaySettingError("中转的地址要以 https:// 开头");
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) throw new RelaySettingError(`中转的地址只写到域名为止：${url.origin}`);
  return url.origin === DEFAULT_PUSH_RELAY ? "" : url.origin;
}

export async function setRelay(patch: { enabled?: boolean; url?: string }): Promise<void> {
  const url = patch.url === undefined ? undefined : normalizeRelayUrl(patch.url);
  await writeState("relay", { ...await relaySetting(), ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }), ...(url === undefined ? {} : { url }) });
}

export type PushRoute = { kind: "own"; key: PushKey } | { kind: "broken"; error: string } | { kind: "relay"; url: string } | { kind: "none" };

export async function currentRoute(): Promise<PushRoute> {
  const read = readPushKey();
  if (read.kind === "ok") return { kind: "own", key: read.key };
  // 文件坏了要管理员来看，不悄悄换一条路。
  if (read.kind === "broken") return { kind: "broken", error: read.error };
  const { enabled, url } = await relayInUse();
  return enabled ? { kind: "relay", url } : { kind: "none" };
}

export type Exit = { kind: "own"; key: PushKey } | { kind: "relay"; url: string };

/** 密钥文件是同步读的，排在最后：前面读库的那一会儿换了、删了也看得到。 */
export async function exitOf(device: Pick<DeviceRow, "relay">): Promise<Exit | null> {
  if (device.relay) return (await relayInUse()).enabled ? { kind: "relay", url: device.relay } : null;
  const read = readPushKey();
  return read.kind === "ok" ? { kind: "own", key: read.key } : null;
}

export const sameExit = (a: Exit, b: Exit | null): boolean =>
  a.kind === "own" ? b?.kind === "own" && a.key.updatedAt === b.key.updatedAt : b?.kind === "relay" && a.url === b.url;

export async function sendableDevicesOf(userId: string): Promise<DeviceRow[]> {
  const rows = await liveDevicesOf(userId);
  const exits = await Promise.all(rows.map(exitOf));
  return rows.filter((_, i) => exits[i]);
}

const matches = (route: PushRoute, device: DeviceRow): boolean => route.kind === "relay" ? device.relay === route.url : !device.relay;

export const deviceView = (route: PushRoute, row: DeviceRow): PushDeviceView =>
  ({ id: row.id, name: row.name, environment: row.environment, registeredAt: row.registeredAt, current: matches(route, row) });

// ── 中转为什么没办 ──────────────────────────────────────────────────────────────────────────────

type RelayProblem = { url: string; code: string; text: string; at: number };

/** 中转明说不给发的；别的过一会儿多半自己就好。 */
const REFUSING = new Set(["closed", "banned"]);
/** 只说得清是哪一条的事，或者这部手机的事，不算中转的问题。 */
const NOT_ITS_FAULT = new Set(["gone", "refused", "replayed"]);
/** 隔这么久才再去问一次。 */
const ASK_EVERY_MS = 5_000;
/** 限频这一类，问一声问不出来，过这么久就不提了。 */
const STALE_MS = 10 * 60_000;
const ASK_TIMEOUT_MS = 4_000;

export async function noteRelay(url: string, outcome: RelayOutcome): Promise<void> {
  if (outcome.kind === "withheld" || (outcome.kind === "refused" && NOT_ITS_FAULT.has(outcome.code))) return;
  if (outcome.kind === "ok") return writeState("relay_problem", null);
  await writeState("relay_problem", { url, code: outcome.kind === "refused" ? outcome.code : outcome.kind, text: explainRelay(outcome), at: Date.now() } satisfies RelayProblem);
}

let asked: { url: string; at: number; answer: Promise<void> } | null = null;

/** 问一声此刻用不用得了，几秒里只问一次。 */
function ask(url: string): Promise<void> {
  if (IS_PREVIEW_INSTANCE) return Promise.resolve();
  if (asked?.url === url && Date.now() - asked.at < ASK_EVERY_MS) return asked.answer;
  const answer = (async () => {
    const outcome = await callRelay(url, { op: "ping" }, { timeoutMs: ASK_TIMEOUT_MS });
    const known = await relayProblem(url);
    // 问得通不等于不限频了：那一条等它自己过去。
    if (outcome.kind === "ok" && known?.code === "limited" && Date.now() - known.at < STALE_MS) return;
    await noteRelay(url, outcome);
  })();
  asked = { url, at: Date.now(), answer };
  return answer;
}

async function relayProblem(url: string): Promise<RelayProblem | null> {
  const problem = await readState<RelayProblem>("relay_problem");
  return problem?.url === url ? problem : null;
}

/** 设置页用：每次都问一声。 */
export async function relayTrouble(url: string): Promise<string | null> {
  await ask(url);
  return (await relayProblem(url))?.text ?? null;
}

/** 手机用：平时不问；上次明说不给发的，问问是不是好了。 */
export async function relayRefusal(url: string): Promise<string | null> {
  if (!REFUSING.has((await relayProblem(url))?.code ?? "")) return null;
  await ask(url);
  const problem = await relayProblem(url);
  return problem && REFUSING.has(problem.code) ? problem.text : null;
}
