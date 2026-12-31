import type { AgentEvent, TokenUsage, UsageAccountingMark } from "../index.ts";
import type { TextAnchor } from "../session-output.ts";

/** 执行过程里的一条记录，服务端 GET /sessions/:id/trace 交出来的那一种（读盘见 server/src/transcript.ts）。 */
export type SessionTraceEntry = {
  at: string;
  turnStartedAt: string;
  /** 这条记录在会话里的号（同 shared/src/session-output.ts 的 RecordIdentity）。老记录、读侧补出来的没有。 */
  seq?: number;
  /** 这一步落在正文的哪个位置（同 shared/src/session-output.ts 的 TextAnchor）。带号的才有。 */
  textAt?: TextAnchor | null;
  /** 服务端**读的时候**补出来的（盘上没有）：图片账本补回的图、子智能体的模型档案。删除指纹不数它们。 */
  origin?: "journal" | "models";
  event:
    | { kind: "text"; text: string }
    | { kind: "thinking"; text: string }
    | Extract<AgentEvent, { kind: "plan" }>
    | Extract<AgentEvent, { kind: "tool" }>
    // source/ref/path:一处正文引用的保存结果(见 shared/src/events.ts)。配对靠 source+ref,
    // 不靠文件名;path 缺省 = 这处引用确实没有副本,`lost: true` 进一步说明「字节当时读到了、
    // 写盘失败了」—— 那一处只能作废,不能拿现在的文件顶上。`pos` 是这处引用的文档节点身份
    // (服务端全文坐标),恢复补回的记录靠它排回文档顺序(见 turnImages)。
    | { kind: "attachment"; path?: string; source?: string; ref?: number; pos?: number; lost?: boolean }
    // level:"notice" = 这条不是故障,是过程里的一句提示(上游在重试、还在等回话)。展示端
    // 据此把它排成「提示」那一行而不是红色异常(见 conversationSegments 的 auxEvent)。
    | { kind: "error"; message: string; level?: "notice" }
    // verifyRound：这一回合属于就地验证的第几轮（不是验证轮时缺省）。它是会话里
    // 唯一能把审查者的发言跟实现回合分开的信号——两者常跑在同一条会话上。
    | { kind: "run"; model: string | null; reasoningEffort: string | null; verifyRound?: number | null }
    // 这一回合的 token 账（服务端每轮至多写一条）。它不是执行过程里的一步，渲染时
    // 要单独摘出去，别混进「执行过程」那串事件。
    | { kind: "usage"; usage: TokenUsage; accounting?: UsageAccountingMark };
};
