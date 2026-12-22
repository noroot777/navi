// 经 Hub 时手机看的是哪一台电脑：定下来、换一台、那台解绑了怎么办。直连时这里什么都不做。
//
//   · 名下的列表靠定时拉取刷新（data.ts 每一轮顺带拉一次），由 Hub 自己答，电脑全不在线也拉得到。
//   · 换到另一台 = 换了连接：开新的一代（freshness.ts），旧那台还在途的请求回来一律作废，列表各留各的。
//   · 正在用的那台解绑了：同样开新的一代，然后停下来等人选。选定之前请求一条都不发。
//   · 旧版本存下的连接没有编号：第一轮拉取先问列表，名下一台就用它，好几台才让人选，不用重新登录。
//   · 还不会分台数的旧 Hub 没有这个列表：照旧不带编号，名下本来就只能绑一台。
//
// 状态放在哪、存在哪由外面接进来（currentMachine.ts），scripts/test-hub-machines.mjs 直接跑这里。
import type { HubMachineView } from "@navi/shared/hub";
import { HubMachineError, HubOfflineError, type HubMachineProblem } from "./connection.ts";
import { claim, issueTicket, nextEpoch } from "./freshness.ts";
import { machineLabel, nextMachineStep, type MachineRef } from "./machines.ts";
import { ApiError } from "./request.ts";

export interface MachineState {
  /** 正在看的那台。 */
  machine: MachineRef | null;
  /** 名下全部，先绑的在前；还没拉到是 null。 */
  machines: HubMachineView[] | null;
  /** 正等人选：值是刚解绑的那台的名字（没有上一台是 null）。不在等是 undefined。 */
  choosing: string | null | undefined;
  /** 这台 Hub 不会分台数，请求不带编号。 */
  singleOnly: boolean;
}

export interface MachineSessionDeps<Lists> {
  viaHub: () => boolean;
  get: () => MachineState;
  set: (next: Partial<MachineState>) => void;
  /** 眼前这台的列表（项目、任务、分组和选中的项目）。 */
  lists: () => Lists;
  /** 清掉上一台的列表和连接状态，换上这几样；`lists` 是要去的那台上次留下的。 */
  reset: (next: Partial<MachineState>, lists?: Lists) => void;
  remembered: () => MachineRef | null;
  remember: (machine: MachineRef) => void;
  /** 一直没带编号连着的，其实就是这一台：记在「没编号」名下的东西归它。 */
  identified: (machine: MachineRef) => void;
}

/** 旧 Hub 对这个地址的答复：没有、不让，或者转给了本机而本机不在线（新 Hub 的列表从不回这个）。 */
const listMissing = (error: unknown): boolean =>
  error instanceof HubOfflineError || (error instanceof ApiError && [403, 404, 405, 501].includes(error.status));

export function createMachineSession<Lists>(deps: MachineSessionDeps<Lists>) {
  // 离开一台时把它的列表留下，切回来先画出来，等下一轮拉取换新。只在内存里，换了 Hub 或 key 就扔。
  const kept = new Map<string, Lists>();

  const settled = () => {
    const { machine, singleOnly } = deps.get();
    return machine !== null || singleOnly;
  };

  /** 停下来等人选。上一台的东西当场清掉。 */
  const stop = (gone: string | null, machines: HubMachineView[] | null) => {
    const { machine } = deps.get();
    if (machine) kept.delete(machine.id);
    if (settled()) {
      nextEpoch();
      deps.reset({ choosing: gone, machines });
    } else {
      deps.set({ choosing: gone, machines });
    }
  };

  const sync = async (fetchList: () => Promise<HubMachineView[]>): Promise<void> => {
    const ticket = issueTicket();
    let machines: HubMachineView[] | null;
    try {
      const got: unknown = await fetchList();
      machines = Array.isArray(got) ? got as HubMachineView[] : null;
    } catch (error) {
      if (!listMissing(error)) throw error;
      machines = null;
    }
    if (!claim("machines", ticket)) return;
    const { machine: current, choosing, singleOnly } = deps.get();
    if (!machines) {
      if (!current) deps.set({ singleOnly: true, choosing: undefined });
      return;
    }
    const step = nextMachineStep({ machines, current, choosing, remembered: deps.remembered() });
    if (step.kind === "choose") {
      stop(step.gone, machines);
      return;
    }
    // 头一次定下来不开新的一代：在这之前一条请求都没发过（不带编号的旧 Hub 除外，那时发去的也是这同一台）。
    const same = current && current.id === step.machine.id && current.name === step.machine.name;
    deps.set({ machines, singleOnly: false, choosing: undefined, ...(same ? {} : { machine: step.machine }) });
    if (!same) deps.remember(step.machine);
    if (singleOnly && !current) deps.identified(step.machine);
  };

  return {
    /** 这一条请求带哪个编号。该选还没选就抛错：不带编号发出去，可能落到另一台上。 */
    requestId(): string | null {
      if (!deps.viaHub()) return null;
      const { machine, singleOnly } = deps.get();
      if (machine) return machine.id;
      if (singleOnly) return null;
      throw new HubMachineError("unspecified");
    },

    /** 知道请求该落到哪台了没有。没有之前，属于某一台的页面都先不挂（MachinePage.tsx）。 */
    known: (): boolean => !deps.viaHub() || settled(),

    /** 名下有好几台时当前这台怎么称呼；只有一台时是 null，界面照旧说「你的 Navi」。 */
    spokenName(): string | null {
      const { machine, machines } = deps.get();
      return machine && machines && machines.length > 1 ? machineLabel(machine, machines) : null;
    },

    /** 开屏：接着用上次那台，不等列表。 */
    restore(): void {
      const machine = deps.viaHub() ? deps.remembered() : null;
      if (machine) deps.set({ machine });
    },

    /** 换了 Hub 或 key：留着的列表是上一个账号的。 */
    forget(): void {
      kept.clear();
    },

    /** 人选了一台。 */
    use(machine: MachineRef): void {
      const { machine: current, machines } = deps.get();
      if (current?.id === machine.id) return;
      if (current) kept.set(current.id, deps.lists());
      nextEpoch();
      deps.reset({ machine: { id: machine.id, name: machine.name }, machines }, kept.get(machine.id));
      deps.remember(machine);
    },

    /** 请求撞上了 Hub 的「对不上是哪一台」。 */
    problem(problem: HubMachineProblem): void {
      const { machine, machines } = deps.get();
      if (problem === "unknown" && machine) stop(machine.name, machines?.filter((m) => m.id !== machine.id) ?? null);
      else stop(null, machines);
    },

    /** 拉一轮：先知道是哪一台，再拉它的列表。已经知道时两样一起拉。 */
    async refresh(fetchList: () => Promise<HubMachineView[]>, pull: () => Promise<void>): Promise<void> {
      if (!deps.viaHub()) return pull();
      if (settled()) {
        await Promise.all([pull(), sync(fetchList).catch(() => {})]);
        return;
      }
      await sync(fetchList);
      if (settled()) await pull();
    },
  };
}
