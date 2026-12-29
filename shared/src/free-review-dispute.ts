// 「驳回」这条支线的类型：执行者不认一轮审查意见、双方辩论、裁定。从 free-workflow.ts 按职责拆出来
// （那份顶到 700 行上限），对外仍从那边再导出，import 路径不变。
/**
 * 「驳回」这条支线的三个概念，**不共用一个状态字段**：
 * - `FreeReviewDispute`：执行者不认某一轮未通过结论（`dispute_review`），链停下来等裁定。
 * - `FreeReviewDebate`：用户看过驳回后让双方各自陈词的那几个旁路回合。
 * - `resolution`：裁定，`ruledBy` 说是谁下的——用户，或者用户设的顾问（只裁用户用起来没区别的
 *   纯技术分歧，用户事后可以推翻，见 ./review-advice.ts）。审查者在辩论收尾时给的 `verdict` 只是它
 *   自己的立场，两者分开存 —— 让被驳回的一方来签字，等于绕过裁定这件事本身。
 */
/**
 * 一次裁定 / 辩论指向的那条驳回：哪条审查链的第几轮。未裁定驳回是任务级的，可以同时
 * 挂着好几条，所以用户动作必须带上它，服务端不替用户挑「当前那条」。
 */
export type FreeReviewDisputeTarget = { runId: string; round: number };

export type FreeReviewDisputeResolution =
  /** 维持审查意见：照报告修 */
  | "upheld"
  /** 采纳执行者：这条未通过意见作废，报告与证据原样留着 */
  | "withdrawn"
  /**
   * 转独立任务：意见**成立**，但偏离了本任务要做的那件事（判据与三种形态见
   * `DEFER_BOUNDARY_CRITERION`，别在这里重写一份）。
   * 建一个 backlog 派生任务把它带走，本轮不再要求在本任务里修；报告与证据同样原样留着。
   *
   * 与 `withdrawn` 的差别只有一处——**这条意见没有作废，只是换了个地方修**。所以它不是
   * 「不想改」的第三种说法：必须由执行者先在 `deferReason` 里逐条写明越界/衍生的依据
   * （没写时服务端拒绝这个裁定），再由用户签字。
   */
  | "deferred";

/** 辩论收尾时**审查者自述**的立场（不是用户裁定，不自动改变任何状态）。 */
export type FreeReviewDebateVerdict = "upheld" | "withdrawn" | "partial";

export type FreeReviewDebateSide = "reviewer" | "executor";
export type FreeReviewDebateStatus = "running" | "finished" | "failed";
export type FreeReviewDebateTurnStatus = "speaking" | "done" | "error";

export interface FreeReviewDebateTurn {
  seq: number;
  side: FreeReviewDebateSide;
  /**
   * 这一段发言的一句话（`PLAIN_SUMMARY_GUIDE`）；null = 还没交卷，或这条是加字段之前的老记录。
   *
   * 七段发言合起来一万字上下（真实样本），而用户开辩论就是为了裁定——他要的是「这段
   * 到底站哪边」，不是逐段读完。界面逐段先摆这一句，正文默认折起来。
   */
  summary: string | null;
  /** 这一段发言正文；还没交卷（speaking/error）时为空串。 */
  statement: string;
  status: FreeReviewDebateTurnStatus;
  startedAt: string;
  endedAt: string | null;
}

export interface FreeReviewDebate {
  id: string;
  status: FreeReviewDebateStatus;
  /** 用户选的来回数；总发言段数 = exchanges * 2 + 1（末尾多一段审查者收尾）。 */
  exchanges: number;
  /** 正在发言的一方；辩论已结束为 null。 */
  currentSide: FreeReviewDebateSide | null;
  verdict: FreeReviewDebateVerdict | null;
  turns: FreeReviewDebateTurn[];
  startedAt: string;
  finishedAt: string | null;
}

export interface FreeReviewDispute {
  /**
   * 写给用户的那一句话（`PLAIN_SUMMARY_GUIDE`）：这条驳回到底要他决定什么。
   * null = 加这个字段之前落的老驳回——界面降级成只显示正文，不假装有摘要。
   *
   * 它是裁定屏的第一行字。两段正文加起来常有两三千字技术论述，用户要的是先知道
   * 「争的是什么」，再决定要不要读依据。
   */
  summary: string | null;
  /** 执行者写的「哪几条不成立 / 哪几条是知情且有意为之」；空串 = 它只提了转出那几条。 */
  reason: string;
  /**
   * 执行者写的「哪几条我认可、但超出本任务边界，建议转独立任务」；null = 没提过。
   *
   * 与 `reason` 分开存而不是挤进同一段文本：界面要据此决定「转为独立任务」那个出口
   * 给不给，服务端也要据此拒绝凭空的 `deferred` 裁定——靠在自由文本里找关键词判断，
   * 等于把一条裁定门禁交给措辞去守。
   */
  deferReason: string | null;
  at: string;
  /** 裁定；null = 还在等。 */
  resolution: FreeReviewDisputeResolution | null;
  /** 谁裁的；null = 还没裁。 */
  ruledBy: "user" | "advisor" | null;
  resolvedAt: string | null;
  /**
   * 用户裁定时写给执行者的要点；null = 没写。
   *
   * 为什么裁定光有三档不够：辩论经常辩出「第 2 条我认，但按后来达成的那个方案做，
   * 不是报告里的原方案」这种结论——`upheld` 会让执行者照原报告改（正好是双方都已
   * 否掉的那版），`withdrawn` 又把整条意见作废，三档一个都表达不了它。没有这一栏时
   * 用户只能事后再手打一条续聊，而那段话不在任何结构化状态里：下次打开任务看不见，
   * 接力到别的机器也不跟着走。
   *
   * 它**压过报告**（措辞见服务端 freeManualRepairPrompt）：裁定人是用户，报告只是
   * 审查者的一份判断。
   */
  resolutionNote: string | null;
  /** `deferred` 裁定后建出的那个 backlog 派生任务；其它裁定恒为 null。 */
  deferredTaskId: string | null;
  /**
   * 非空 = 还没裁定时，用户自己又派（或重跑）了一轮审查，这条驳回不再等裁定。它不是裁定：
   * `resolution` 仍为 null，界面按「被新一轮审查取代」显示，不再当待办。
   */
  supersededAt: string | null;
  /** 这一条驳回上开过的辩论，按开始时间排；空数组 = 还没辩过。中断过的可以重开，
   *  所以同一条驳回上可能有多条（辩完的那条会挡住再开，判据在服务端）。 */
  debates: FreeReviewDebate[];
}
