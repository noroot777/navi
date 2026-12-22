// 经 Hub 时，这个账号名下有好几台电脑，手机此刻看的是哪一台（docs/hub.md 6.5、6.7）。
//
// 这里只放纯函数：拿到机器列表之后该接着用哪一台、要不要让人选，以及列表里每一行怎么写。状态怎么变在
// machineSession.ts，两边都由 scripts/test-hub-machines.mjs 直接跑（所以本地 import 带 .ts 后缀）。
import type { HubMachineView } from "@navi/shared/hub";
import { formatSeenAt } from "./connection.ts";

/** 手机记得的一台电脑。名字跟着编号一起存：它解绑以后列表里查不到了，还得说得出是哪台。 */
export interface MachineRef {
  id: string;
  name: string;
}

export type MachineStep =
  /** 就用这一台（正在用的那台也走这里，名字可能刚改过）。 */
  | { kind: "use"; machine: MachineRef }
  /** 得由人选。`gone` = 刚才在用、现在已经解绑的那台的名字。 */
  | { kind: "choose"; gone: string | null };

/**
 * 拿到列表以后怎么办。
 *
 * 正在用的那台解绑了，剩下哪怕只有一台也不自己换过去：眼前的内容会整屏变成另一台的，得先让人知道。只有从头
 * 开始（刚登录、从不带编号的旧版本升上来）时，名下一台才直接用。
 */
export function nextMachineStep(input: {
  machines: readonly HubMachineView[];
  current: MachineRef | null;
  /** 正在让人选：上一台叫什么（没有上一台是 null）。不在选是 undefined。 */
  choosing: string | null | undefined;
  /** 上次在这个 Hub 上用的那台。 */
  remembered: MachineRef | null;
}): MachineStep {
  const { machines, current, choosing, remembered } = input;
  const wanted = current ?? remembered;
  const found = wanted ? machines.find((m) => m.id === wanted.id) : undefined;
  if (found) return { kind: "use", machine: { id: found.id, name: found.name } };
  const gone = current?.name ?? choosing ?? null;
  if (machines.length === 1 && gone === null) return { kind: "use", machine: { id: machines[0]!.id, name: machines[0]!.name } };
  return { kind: "choose", gone };
}

/** 存下来的那条读回来：形状不对（或者没存过）就当没有。 */
export function parseMachineRecord(raw: string | null): (MachineRef & { hub: string }) | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<MachineRef & { hub: string }> | null;
    if (!value || typeof value.hub !== "string" || typeof value.id !== "string" || !value.id) return null;
    return { hub: value.hub, id: value.id, name: typeof value.name === "string" ? value.name : "" };
  } catch {
    return null;
  }
}

/** 给人看的名字；只有列表里重名时才跟上短编号。 */
export function machineLabel(machine: MachineRef, machines: readonly MachineRef[]): string {
  const name = machine.name || machine.id;
  return machines.some((m) => m.id !== machine.id && m.name === machine.name) ? `${name} · ${machine.id}` : name;
}

/** 列表里名字底下那一行。 */
export function machineSeenText(machine: HubMachineView, now: Date = new Date()): string {
  if (machine.online) return "在线";
  const at = machine.lastSeenAt ? formatSeenAt(machine.lastSeenAt, now) : null;
  return at ? `不在线，上次在线是 ${at}` : "还没连上过";
}
