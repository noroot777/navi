// 经 Hub 打开时页顶那几句话的判据（docs/hub.md 第 8 节、5.4）。纯函数，回归 test:hub-view 钉住。
import type { HubMachineErrorBody, HubOfflineBody, HubPresence } from "@navi/shared/hub";

/** Hub 支持的本机版本区间往前数几个版本（5.4，用户拍板）。 */
export const HUB_SUPPORTED_BEHIND = 10;

type Semver = [number, number, number];

const semverOf = (value: string | null | undefined): Semver | null => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value ?? "");
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
};

/**
 * 本机和 Hub 的版本差到了要提示的地步没有（5.4）：
 *  · `localNewer`：本机比 Hub 新。页面照发，但 Hub 自己处理的那几条接口（账号、登录、绑定）可能不全；
 *  · `localTooOld`：本机比「Hub 往前数 10 个版本」还旧。
 * 只比官方版本号（`x.y.z`）：自己构建的 `dev+…` 没有先后可言，不提示。
 *
 * 「往前数 10 个版本」数的是发布次数，页面手里只有两个版本号、没有发布清单，数不出中间隔了几次。所以只在
 * **确实**落后超过 10 版时才说：同一条 x.y 线上差的是补丁号；本机在更早的线上时，Hub 那条线上至少已经发过
 * `补丁号 + 1` 次，光这一段就超过 10 版才算。宁可漏说，不误报 —— 误报会让每个刚好跨了一条线的人一直看着它。
 */
export function hubVersionGap(hubVersion: string | null | undefined, localVersion: string | null | undefined): "localNewer" | "localTooOld" | null {
  const hub = semverOf(hubVersion);
  const local = semverOf(localVersion);
  if (!hub || !local) return null;
  const order = local[0] - hub[0] || local[1] - hub[1] || local[2] - hub[2];
  if (order > 0) return "localNewer";
  if (order === 0) return null;
  const sameLine = local[0] === hub[0] && local[1] === hub[1];
  const atLeastBehind = sameLine ? hub[2] - local[2] : hub[2] + 1;
  return atLeastBehind > HUB_SUPPORTED_BEHIND ? "localTooOld" : null;
}

const pad = (value: number) => String(value).padStart(2, "0");

/** `12-21 16:07`：按看的人自己的时钟。读不出来是 null。 */
export function shortWhen(iso: string | null | undefined): string | null {
  const at = iso ? new Date(iso) : null;
  if (!at || !Number.isFinite(at.getTime())) return null;
  return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** 用不到这台本机时页顶那一句：不在线（和 Hub 的离线页同一句话，第 8 节），或者网址指不到名下的哪一台（6.7）。在线是 null。 */
export function hubOfflineLine(presence: Pick<HubPresence, "bound" | "pick" | "online" | "lastSeen" | "version"> | null): string | null {
  if (!presence || presence.online) return null;
  if (!presence.bound) return "这个账号已经不绑本机了";
  if (presence.pick === "unknown") return "这台电脑已经不在你的账号名下";
  if (presence.pick !== "ok") return "你绑了几台电脑，这个网址没说是哪一台";
  const when = shortWhen(presence.lastSeen);
  const last = when ? `，上次在线是 ${when}${presence.version ? `（版本 ${presence.version}）` : ""}` : "";
  return `你的 Navi 不在线${last}。在自己电脑上打开 Navi，它会自动连回来`;
}

/**
 * Hub 回的 503 `hubOffline` 合进手里那份：不在线、绑没绑、上次在线。不是这种 503，或者手里那份已经是这样了，回 null
 * （不用改，也不用再问）。
 */
export function presenceAfterOffline(current: HubPresence | null, body: Partial<HubOfflineBody> | null): HubPresence | null {
  if (!body?.hubOffline || !current) return null;
  const bound = typeof body.bound === "boolean" ? body.bound : current.bound;
  if (!current.online && current.bound === bound) return null;
  return { ...current, online: false, bound, lastSeen: body.lastSeen?.at ?? current.lastSeen, version: body.lastSeen?.version ?? current.version };
}

/** Hub 回的 409 `hubMachine`（挑不出是哪一台，6.7）合进手里那份；回 null 的意思同上。 */
export function presenceAfterMachineError(current: HubPresence | null, body: Partial<HubMachineErrorBody> | null): HubPresence | null {
  if (!body?.hubMachine || !current || current.pick === body.hubMachine) return null;
  return { ...current, bound: true, pick: body.hubMachine, machine: null, online: false };
}
