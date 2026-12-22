// 经 Hub 时手机看的是哪一台电脑：定下来、换一台、那台解绑了怎么办。直连时这里什么都不做。
//
//   · 名下的列表靠定时拉取刷新（data.ts 每一轮顺带拉一次），由 Hub 自己答，电脑全不在线也拉得到。
//   · 换到另一台 = 换了连接：开新的一代（freshness.ts），旧那台还在途的请求回来一律作废，列表各留各的。
//   · 正在用的那台解绑了：同样开新的一代，然后停下来等人选。选定之前请求一条都不发。
//   · **请求只发给会核对编号的 Hub**：带着编号发出去，落到哪台仍由 Hub 说了算。会答名单的 Hub 才核对编号、对不上就拒；
//     第一期的 Hub 没有名单，也不看编号，中途改绑了会把请求交给另一台，手机这边怎么补查都赶不上。所以每次打开先问
//     到名单才往下走，没有名单的 Hub 就停下来说要升级，一条请求都不发。
//   · 旧版本存下的连接没有编号：第一轮拉取先问列表，名下一台就用它，好几台才让人选，不用重新登录。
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
  /** 名单没问到、停在这里：给人看的原因。照样每一轮再问，问到就清掉。 */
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

/** 不是一时连不上，是这样下去哪条请求都不该发：key 作废了，或者这台 Hub 没有名单（也就不核对编号）。 */
const refused = (error: unknown): boolean => error instanceof ApiError && (error.status === 401 || error.status === 404);

function problemText(error: unknown): string {
  if (error instanceof ApiError && error.status === 401) return "这把 key 不能用了（可能已被重置或停用），到设置里换一把";
  if (error instanceof ApiError && error.status === 404) return "这台 Hub 的版本太旧，手机 app 用不了。请 Hub 的管理员升级，升级好了这里会自己接上";
  return `连不上 Hub：${error instanceof Error ? error.message : String(error)}`;
}

export function createMachineSession<Lists>(deps: MachineSessionDeps<Lists>) {
  // 离开一台时把它的列表留下，切回来先画出来，等下一轮拉取换新。只在内存里，换了 Hub 或 key 就扔。
  const kept = new Map<string, Lists>();
  // 上次看的那台，等名单确认：在就接着用，没了就说得出是哪台没了。
  let resuming: MachineRef | null = null;

  const settled = () => deps.get().machine !== null;

  /** 停下来等人选。上一台的东西当场清掉。 */
  const stop = (gone: string | null, machines: HubMachineView[] | null) => {
    const { machine } = deps.get();
    if (machine) kept.delete(machine.id);
    resuming = null;
    if (settled()) {
      nextEpoch();
      deps.reset({ choosing: gone, machines });
    } else {
      deps.set({ choosing: gone, machines, machinesProblem: null });
    }
  };

  const sync = async (fetchList: () => Promise<HubMachineView[]>): Promise<void> => {
    const ticket = issueTicket();
    let machines: HubMachineView[];
    try {
      machines = await fetchList();
      if (!Array.isArray(machines)) throw new Error("Hub 的答复看不懂");
    } catch (error) {
      if (error instanceof StaleConnectionError || !claim("machines", ticket)) throw error;
      const { machine } = deps.get();
      const machinesProblem = problemText(error);
      if (!machine) {
        deps.set({ machinesProblem });
      } else if (refused(error)) {
        resuming = machine;
        nextEpoch();
        deps.reset({ machinesProblem });
      }
      throw new Error(machinesProblem);
    }
    if (!claim("machines", ticket)) return;
    const { machine, choosing } = deps.get();
    const current = machine ?? resuming;
    const step = nextMachineStep({ machines, current, choosing, remembered: deps.remembered() });
    if (step.kind === "choose") {
      stop(step.gone, machines);
      return;
    }
    // 头一次定下来不开新的一代：在这之前一条请求都没发过，页面也没挂。
    resuming = null;
    const same = machine && machine.id === step.machine.id && machine.name === step.machine.name;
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

    /** 开屏：打算接着看上次那台。 */
    restore(): void {
      resuming = deps.viaHub() ? deps.remembered() : null;
    },

    /** 换了 Hub 或 key：留着的列表是上一个账号的，上次那台也不一定还在名下。 */
    forget(): void {
      kept.clear();
      resuming = null;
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
