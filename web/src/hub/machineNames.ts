// 名下的电脑怎么称呼（docs/hub.md 6.7）。平时只说名字；同名的不止一台时才带上编号，编号就是网址参数 `machine` 里那个。
import { hubMachineId, type HubBindingView } from "@navi/shared/hub";
import { seenLabel } from "../lib/pairing.ts";

export interface NamedMachine {
  id: string;
  name: string;
}

const UNNAMED = "没有名字的电脑";

/** 名字旁边要不要带编号：同名的不止一台时是它的编号，否则 null。 */
export function twinTag(machine: NamedMachine, all: readonly NamedMachine[]): string | null {
  return all.some((other) => other.id !== machine.id && other.name === machine.name) ? machine.id : null;
}

/** 写进一句话里的叫法：「公司 Mac」，重名时「公司 Mac（aaaa1111）」。 */
export function machineLabel(machine: NamedMachine, all: readonly NamedMachine[]): string {
  const tag = twinTag(machine, all);
  return tag ? `${machine.name}（${tag}）` : machine.name;
}

/** 绑定记录（管理员看的那份）里的那台电脑；机器名可能没报过。 */
export const bindingMachine = (row: HubBindingView): NamedMachine => ({ id: hubMachineId(row.fingerprint), name: row.machineName.trim() || UNNAMED });

/** 一台电脑上次什么时候在：「上次在线 3 小时前」。 */
export const lastOnline = (machine: { lastSeenAt: string | null }): string =>
  machine.lastSeenAt ? `上次在线 ${seenLabel(machine.lastSeenAt)}` : "还没连上来过";
