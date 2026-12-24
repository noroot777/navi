// 调度台没开起来：怎么说、说几遍、状态落回哪儿。开台本身在 session.ts。
import { setTaskStatus } from "../status.js";
import { Undeliverable } from "../undeliverable.js";
import { noteToLead } from "./lead-note.js";

/**
 * 开台途中被「停止全组」撤回 —— 这不是失败,是用户的停止真的生效了。停没停只认那次开台的 `halted` 和这句话自己
 * 有没有盖章(halt-boundary.ts),不看它最后是怎么断的。
 */
export class TeamOpenHalted extends Undeliverable {
  constructor() {
    super("开台途中被「停止全组」撤回");
  }
}

/** 每个团队最近一次说过的失败原因。 */
const told = new Map<string, string>();

/** 开成了：下一次再失败时，同一个原因照样要说。 */
export function forgetOpenFailure(taskId: string): void {
  told.delete(taskId);
}

// 开台失败:原因照上面的通道写回去,状态落回 idle —— 团队没有终态,开不起来就是待命。
//
// `retrying` = 那句话还在待发送里、会自己重投:同一个原因只说一遍,不然故障不恢复时每次重投都往会话里
// 添一条一模一样的。`lost` = 进程起来过、话已经交出去了才失败:不会再投第二遍,会话里又可能没记上,原文留在这儿。
//
// 只管说明,不影响这次开台怎么了结:说明自己写不成就记日志,绝不往外抛 —— 抛出去会顶掉原来那个错,
// 投递那一层就分不清是用户停的还是一时故障(停了的团队会自己又开起来)。
export async function reportOpenFailure(
  taskId: string, err: unknown, { retrying, lost, live }: { retrying: boolean; lost: string; live: () => boolean },
): Promise<void> {
  const halted = err instanceof TeamOpenHalted;
  // 撤回之后用户可能已经另发一句、新的一台正在起。那时「团队保持待命」是假话,状态更不能
  // 被盖回 idle —— 用户看到的会是「刚发的指令跑起来了,界面却写着待命」。这一档索性什么都
  // 不说:noteToLead 写的是**最近一条**调度台会话,也就是刚开那条,一句关于上一次开台的红色
  // 说明插进去只会读成「新指令一上来就出错了」。停止本身在当时已经可见(状态落了 idle),
  // 之后变回运行中是用户自己发的那句话的结果。
  if (halted && live()) return;
  // 被用户停止撤回的那一种照着「启动失败」报,会让他以为自己点坏了什么。
  const why = `调度台启动失败：${err instanceof Error ? err.message : String(err)}`;
  const again = retrying && !(err instanceof Undeliverable);
  if (!again || told.get(taskId) !== why) {
    const noted = await noteToLead(taskId, halted
      ? "这次开台在启动调度台进程之前被「停止全组」撤回了，团队保持待命。"
      : `${why}${again ? "。这句话留在待发送里，会自动重试。" : lost ? `\n原文：${lost}` : ""}`);
    if (again && noted) told.set(taskId, why);
  }
  if (live()) return; // 写说明这段时间里新的一台起来了,同上:别动它的状态
  await setTaskStatus(taskId, "idle").catch((error) => console.error(`[navi] 开台失败后写回待命没成(${taskId}):`, error));
}
