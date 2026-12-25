// 一个经 Hub 的请求落到名下哪一台本机（docs/hub.md 6.7）。转发、`/api/health`、`/api/auth/state` 的 hub 段、
// 发页面都从这一处挑，判据只有一份：
//
//  · 名下一台：不带编号就是它；带了编号照样要对得上。
//  · 名下好几台：必须带编号，没带是 `unspecified` —— 这里从不替人挑一台。页面要不要跳到「上次看的那台」是
//    web-pages.ts 的事，它跳完网址里就有编号了。
//  · 编号对不上（解绑了、是别人的、写错了、带了两个不一样的）：一律 `unknown`，不退回名下别的机器，也不说
//    是哪一种 —— 编号不是凭证，不替人确认「这台绑在别人名下」。
import { hubMachineId, type HubMachineErrorBody, type HubMachineView } from "@navi/shared/hub";
import { shortFingerprint } from "../handoff-identity.js";
import { bindingName, bindingsOfUser, type BindingRow } from "./bindings.js";
import type { TunnelEntry } from "./tunnel-registry.js";

/** `machines` 是名下全部（先绑的在前），给「有哪几台可以选」用。 */
export type MachinePick =
  | { kind: "ok"; binding: BindingRow; machines: BindingRow[] }
  | { kind: "unbound"; machines: BindingRow[] }
  | { kind: "unspecified"; machines: BindingRow[] }
  | { kind: "unknown"; machines: BindingRow[] };

export async function pickMachine(userId: string, machineId: string | null): Promise<MachinePick> {
  return pickFrom(await bindingsOfUser(userId), machineId);
}

export function pickFrom(machines: BindingRow[], machineId: string | null): MachinePick {
  if (!machines.length) return { kind: "unbound", machines };
  if (machineId === null) return machines.length === 1 ? { kind: "ok", binding: machines[0]!, machines } : { kind: "unspecified", machines };
  const matched = machines.filter((row) => hubMachineId(row.fingerprint) === machineId);
  return matched.length === 1 ? { kind: "ok", binding: matched[0]!, machines } : { kind: "unknown", machines };
}

const UNNAMED = "没有名字的电脑";

/** 给人看的名字。可能既没起过、本机也没报。 */
export const machineName = (binding: BindingRow): string => bindingName(binding) || UNNAMED;

/** 名下还有别的同名的：名字旁边要带上编号（网址参数 `machine` 里那个），否则 null。 */
export const twinTag = (binding: BindingRow, machines: BindingRow[]): string | null =>
  machines.some((row) => row.fingerprint !== binding.fingerprint && machineName(row) === machineName(binding)) ? hubMachineId(binding.fingerprint) : null;

/** 一句话里怎么叫这台上的 Navi：名下只有一台时就是「你的 Navi」。 */
export function naviOf(binding: BindingRow, machines: BindingRow[]): string {
  if (machines.length < 2) return "你的 Navi";
  const tag = twinTag(binding, machines);
  return `「${machineName(binding)}${tag ? `（${tag}）` : ""}」上的 Navi`;
}

export function machineError(kind: "unspecified" | "unknown"): HubMachineErrorBody {
  return {
    error: kind === "unspecified"
      ? "你名下有好几台电脑，这个请求没说是哪一台：刷新页面，选一台再继续"
      : "网址里指的这台电脑不在你的账号名下（可能已经解绑）：从 Hub 首页重新选一台",
    hubMachine: kind,
  };
}

/** `peek`：这台机器此刻的隧道，没连着是 null。 */
export function machineView(binding: BindingRow, peek: (userId: string, fingerprint: string) => TunnelEntry | null): HubMachineView {
  const entry = peek(binding.userId, binding.fingerprint);
  return {
    id: hubMachineId(binding.fingerprint),
    name: machineName(binding),
    reportedName: binding.machineName.trim() || UNNAMED,
    fingerprint: binding.fingerprint,
    shortFingerprint: shortFingerprint(binding.fingerprint),
    online: !!entry,
    lastSeenAt: entry ? new Date(entry.lastAck).toISOString() : binding.lastSeenAt,
    version: entry?.version ?? binding.lastVersion,
    boundAt: binding.boundAt,
  };
}
