// 经 Hub 时手机看的是哪一台电脑：定下来、换一台、那台解绑了怎么办。直连时这里什么都不做。
//
//   · 名下的列表靠定时拉取刷新（data.ts 每一轮顺带拉一次），由 Hub 自己答，电脑全不在线也拉得到。
//   · 换到另一台 = 换了连接：开新的一代（freshness.ts），旧那台还在途的请求回来一律作废，列表各留各的。
//   · 正在用的那台解绑了：同样开新的一代，然后停下来等人选。选定之前请求一条都不发。
//   · 旧版本存下的连接没有编号：第一轮拉取先问列表，名下一台就用它，好几台才让人选，不用重新登录。
//   · 每一刻都知道连着的是哪台（编号来自那台电脑自己的指纹，旧 Hub 也问得出来，hubMachineList.ts）。问不到就
//     停在问不到，不拿「名下只有一台」当成「就是刚才那台」。
//
// 状态放在哪、存在哪由外面接进来（currentMachine.ts），scripts/test-hub-machines.mjs 直接跑这里。
import type { HubMachineView } from "@navi/shared/hub";
import { HubMachineError, type HubMachineProblem } from "./connection.ts";
import { claim, issueTicket, nextEpoch, StaleConnectionError } from "./freshness.ts";
import { machineLabel, nextMachineStep, type MachineRef } from "./machines.ts";
import { ApiError } from "./request.ts";

export interface MachineState {
  /** 正在看的那台。 */
  machine: MachineRef | null;
  /** 名下全部，先绑的在前；还没拉到是 null。 */
  machines: HubMachineView[] | null;
  /** 正等人选：值是刚解绑的那台的名字（没有上一台是 null）。不在等是 undefined。 */
  choosing: string | null | undefined;
  /** 还没定下是哪台、名单又没问到：给人看的原因。 */
  machinesProblem: string | null;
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
}

function problemText(error: unknown): string {
  if (error instanceof ApiError && error.status === 401) return "这把 key 不能用了（可能已被重置或停用），到设置里换一把";
  return `连不上 Hub：${error instanceof Error ? error.message : String(error)}`;
}

export function createMachineSession<Lists>(deps: MachineSessionDeps<Lists>) {
  // 离开一台时把它的列表留下，切回来先画出来，等下一轮拉取换新。只在内存里，换了 Hub 或 key 就扔。
  const kept = new Map<string, Lists>();

  const settled = () => deps.get().machine !== null;

  /** 停下来等人选。上一台的东西当场清掉。 */
  const stop = (gone: string | null, machines: HubMachineView[] | null) => {
    const { machine } = deps.get();
    if (machine) kept.delete(machine.id);
    if (settled()) {
      nextEpoch();
      deps.reset({ choosing: gone, machines });
    } else {
      deps.set({ choosing: gone, machines, machinesProblem: null });
    }
  };

  const sync = async (fetchList: () => Promise<HubMachineView[]>): Promise<void> => {
    const ticket = issueTicket();
    const machines = await fetchList();
    if (!claim("machines", ticket)) return;
    const { machine: current, choosing } = deps.get();
    const step = nextMachineStep({ machines, current, choosing, remembered: deps.remembered() });
    if (step.kind === "choose") {
      stop(step.gone, machines);
      return;
    }
    // 头一次定下来不开新的一代：在这之前一条请求都没发过，页面也没挂。
    const same = current && current.id === step.machine.id && current.name === step.machine.name;
    deps.set({ machines, machinesProblem: null, choosing: undefined, ...(same ? {} : { machine: step.machine }) });
    if (!same) deps.remember(step.machine);
  };

  return {
    /** 这一条请求带哪个编号。该选还没选就抛错：不带编号发出去，可能落到另一台上。 */
    requestId(): string | null {
      if (!deps.viaHub()) return null;
      const { machine } = deps.get();
      if (machine) return machine.id;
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
      try {
        await sync(fetchList);
      } catch (error) {
        if (!settled() && !(error instanceof StaleConnectionError)) deps.set({ machinesProblem: problemText(error) });
        throw error;
      }
      if (settled()) await pull();
    },
  };
}
