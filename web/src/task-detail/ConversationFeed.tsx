import { reasoningEffortLabel } from "@navi/shared/cli-presets";
import { Fragment, memo, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { File, ShieldCheck } from "@phosphor-icons/react";
import type { Session, TaskListItem } from "@navi/shared";
import type { FreeReviewRun, TaskDiscussion } from "@navi/shared";
import type { ReviewAdvice } from "@navi/shared/review-advice";
import type { TaskCreationOrigin } from "@navi/shared/task-origin";
import type { ConversationEventItem, ConversationItem, ConversationSource } from "./conversationModel.ts";
import { conversationTailKey } from "./conversationModel.ts";
import { annotationBatchDisplayText } from "@navi/shared/page-annotation-display";
import { ConversationScrollControls } from "../components/ConversationScrollControls.tsx";
import { AgentTurnBody } from "../components/AgentTurnBody.tsx";
import { draftingLabel } from "@navi/shared/conversation/executionWords";
import type { DraftingEvent } from "@navi/shared";
import { AgentIcon, hasAgentIcon } from "../components/AgentIcon.tsx";
import { CopyButton } from "../components/CopyButton.tsx";
import { ImagePreviewGroup } from "../components/ImagePreview.tsx";
import { MarkdownBody } from "../components/MarkdownBody.tsx";
import { MessageText } from "../components/MessageText.tsx";
import { LiveStrip } from "../components/LiveStrip.tsx";
import { PrerequisiteWait } from "./PrerequisiteWait.tsx";
import { ConflictLine, type ConflictActions } from "./ConflictLine.tsx";
import { RESOLVING_TEXT } from "../lib/conflictCopy.ts";
import { liveRunActor, runActivityCopy, runActivityPhase, runActivityTail } from "@navi/shared/run-activity";
import { MessageAttachments } from "./Attachments.tsx";
import { conversationFeedRows, reviewLaneMessageRoles, type ReviewLaneMessageRole } from "./conversationReviewLanes.ts";
import { conversationDebateRows } from "./conversationDebateRows.ts";
import { conversationDiscussionRows } from "./conversationDiscussionRows.ts";
import { conversationAdviceRows } from "./conversationAdviceRows.ts";
import { conversationSystemRows, laneReceipts, laneTailFootnote, type ConversationFootnoteRow, type TurnReceipt } from "./conversationSystemRows.ts";
import { DebateBubble } from "./DebateBubble.tsx";
import { discussionLive } from "../free-workflow/discussionModel.ts";
import { DiscussionBubble } from "./DiscussionBubble.tsx";
import { AdviceBubble, type AdviceBubbleActions } from "./AdviceBubble.tsx";
import { laneRoundOpener } from "./reviewLaneLinks.ts";
import type { ConversationReviewLane } from "./conversationReviewLanes.ts";
import { reviewPanelSources, reviewTargetLocatable, type ReviewTarget } from "../review/reviewTarget.ts";
import { CommandReply, SystemAuthoredMessage } from "./SystemNotice.tsx";
import { isReviewSystemPrompt } from "./systemNoticeModel.ts";
import { isUnshownNotice, noticeView, questionsOnScreen, type NoticeContext } from "./timelineNoticeCopy.ts";
import { FootnoteLine } from "./FootnoteLine.tsx";
import { noticeLink, type NoticeLinkTargets } from "./noticeLinks.ts";
import { ReviewBubble } from "./ReviewBubble.tsx";
import { feedRowAt, interleaveAsides, type FeedAside } from "./feedAsides.ts";
import { adviceAnswerShown } from "../free-workflow/adviceModel.ts";
import { reviewProgress } from "./reviewProgress.ts";
import { footnoteKey, type FootnotePart, type TurnFootnote } from "./turnFootnote.ts";
import { sameSettledTurn } from "./settledTurnMemo.ts";
import { crashedTurns } from "@navi/shared/conversation/turnFailure";
import { useJustEnded } from "./useJustEnded.ts";
import { conversationKeys } from "./conversationKeys.ts";
import {
  ReceiptReviewContext, TurnReceiptLog, TurnReceiptsToggle, TurnReceipts, useTurnReceipts, type ReceiptReview,
} from "./TurnReceipts.tsx";
import { reviewLocked } from "../free-workflow/freeReviewCopy.ts";
import { openDisputeTarget, sameDisputeTarget } from "../free-workflow/disputeRuling.ts";
import { NaviLoader } from "../brand/NaviLoader.tsx";
import { footnoteActions } from "./footnoteActions.ts";
import { RetryCta } from "./RetryCta.tsx";
import { laneNoVerdicts } from "./reviewNoVerdictCause.ts";
import type { ReviewRetryAction, TurnRetryAction } from "./turnRetry.ts";
import { durationBetween, formatInstant, parseAttachmentText } from "./utils.ts";
import { AnsweredQuestionMessage, looseAnswerAsides, pairHistory, QuestionHistoryError, QuestionHistoryProvider } from "./QuestionHistory.tsx";
import { useQuestionHistory } from "./useQuestionHistory.ts";
import { dispatchLaunchOf } from "@navi/shared/dispatch-suggestion";
import { isQuestionAnswer, type QuestionRecord } from "@navi/shared/questions";
import { canForkReply } from "./conversationFork.ts";
import { MonitorWakeReply } from "./MonitorWakeInput.tsx";
import { monitorWakeInput, monitorWakeReplyIds } from "@navi/shared/conversation/monitorWakeModel";
import { foldMonitorWakes } from "@navi/shared/conversation/monitorWakeTurns";
import { turnCauseText } from "@navi/shared/conversation/turnCause";
import { mergeNoticeItems, useRejectionNotices } from "./useRejectionNotices.ts";
import { ReclaimTurnSwitch } from "./ReclaimTurnSwitch.tsx";
import { DeleteMessageButton, MessageDeleteProvider, type DeletableItem } from "./MessageDelete.tsx";
import { TurnActions } from "./TurnActions.tsx";
import { ReuseInputButton, type ReusableInput } from "./ReuseInput.tsx";
import { conversationInputAnchor, conversationInputs, REQUIREMENT_INPUT_ID, requirementAuthor } from "./conversationInputs.ts";
import { BotFeedContext } from "../bot/botFeedContext.ts";
import { BotAvatar } from "../bot/BotAvatar.tsx";

// 审查者的身份标：这一回合不是在做需求，是在验收刚才的产物。就地验证跑在被验任务
// 自己的会话里（常常还是同一个执行器），不标出来的话它跟上一条实现回合长得一模一样。
function ReviewerBadge({ round }: { round: number | null }) {
  return (
    <span className="verify-badge">
      <ShieldCheck size={11} weight="fill" aria-hidden="true" />
      审查者{round ? ` · 第 ${round} 轮` : ""}
    </span>
  );
}

const AgentMessage = memo(AgentMessageView, sameSettledTurn);

function AgentMessageView({
  item,
  taskId,
  hideTime,
  laneRole,
  onFork,
  onAskSideChat,
  wakeReply,
  taskActive,
  receipts,
  footnote,
  drafting,
}: {
  item: Extract<ConversationItem, { kind: "agent" }>;
  /** 这条发言是在哪个任务的工作目录里说的（正文里的图靠它去那个目录取），见 AgentTurnBody。 */
  taskId: string;
  /** 紧邻的旁注已经显示了同一个时间。 */
  hideTime?: boolean;
  /** 这条发言在一轮审查里的位置：审查者气泡上那一行已经把身份（lead 还包括时间）说过一遍了。 */
  laneRole?: ReviewLaneMessageRole;
  onFork?: () => void;
  onAskSideChat?: (quote: string) => void;
  wakeReply?: boolean;
  /** 任务此刻在跑或排着。没有结束时刻的那一回合只有这时才算「还在说」——历史记录缺了结束时刻不算。 */
  taskActive: boolean;
  /** 记在这一回合上的回执（conversationSystemRows）。 */
  receipts?: readonly TurnReceipt[];
  /**
   * 这一回合的尾注（验收了、这一轮没办成……那一句小灰字），摆在正文下面、
   * 回合尾那排操作上面。`key` 是它的签名：收口的回合只在它变了时重画。
   */
  footnote?: { node: ReactNode; key: string };
  /** 这一回合此刻正在生成的那一步（见 AgentTurnBody）。 */
  drafting?: DraftingEvent | null;
}) {
  const log = useTurnReceipts();
  // Bot 的对话里说话的是 Bot：画它的头像和名字（bot/botFeedContext.ts）。
  const botFeed = useContext(BotFeedContext);
  const duration = durationBetween(item.at, item.endedAt);
  const reviewer = item.reviewer;
  const showIdentity = !item.continuation && !laneRole;
  const cause = turnCauseText(item);
  // 轮次徽标只是审查者气泡上「第 N 轮审查」的复读，摊开的那一轮里一律不出。
  const showBadge = !!reviewer && !item.continuation && !laneRole;
  // 回合头只留名字：模型、智能水平、时间、用时排成一句，
  // 指到这一回合才出现。审查者气泡上已经说过时间的那条（lead）不再说。
  const meta = [
    showIdentity && item.run ? item.run.model || "CLI 默认" : null,
    showIdentity && item.run ? reasoningEffortLabel(item.run.reasoningEffort || "默认") : null,
    !hideTime && item.at && laneRole !== "lead" ? formatInstant(item.at) : null,
    duration && laneRole !== "lead" ? `${duration} 用时` : null,
  ].filter(Boolean).join(" · ");
  const live = !item.endedAt && taskActive;
  // 认得出是哪家的就画那家的标，认不出（自定义 CLI）才退回执行器名的首字母。
  const branded = !reviewer && hasAgentIcon(item.agentType);
  const head = showIdentity || showBadge || !!meta;
  // 看着它收口的那一下：尾栏淡入一次、约两秒后收回，过程摘要那一行淡入（run-5）。
  const justEnded = useJustEnded(live);
  return (
    <article
      className={`task-message task-message--agent${item.continuation ? " is-continuation" : ""}${reviewer ? " is-reviewer" : ""}${laneRole ? " is-lane-owned" : ""}${live ? " is-live" : ""}${justEnded ? " is-just-ended" : ""}`}
    >
      {/* 摊开的那一轮就挂在审查者气泡下面：每条发言再挂一颗盾，只是把同一个身份画两遍。 */}
      {!laneRole && botFeed && <span className="task-message-avatar is-branded" aria-hidden="true">{!item.continuation && <BotAvatar bot={botFeed.bot} size="msg" />}</span>}
      {!laneRole && !botFeed && (
        <span className={`task-message-avatar${branded ? " is-branded" : ""}`} aria-hidden="true">
          {item.continuation ? "" : reviewer ? <ShieldCheck size={13} weight="fill" /> : branded ? <AgentIcon agent={item.agentType} size={16} /> : item.label.slice(0, 1).toUpperCase()}
        </span>
      )}
      <div className="task-message-content">
        {head && (
          <header className="turn-head">
            {showIdentity && <b>{botFeed?.bot.name ?? item.label}</b>}
            {showIdentity && cause && <span className="turn-cause">{cause}</span>}
            {showBadge && <ReviewerBadge round={reviewer.round} />}
            {meta && <span className="turn-meta">{meta}</span>}
            {/* 删除紧跟在那一句后面，跟它一起指到才出；还在说的那一回合删不了，按钮自己会缺席。 */}
            {!live && <DeleteMessageButton item={item} />}
          </header>
        )}
        {wakeReply && <MonitorWakeReply />}
        <AgentTurnBody segments={item.segments} running={!item.endedAt} taskId={taskId} since={live ? item.at : undefined} drafting={live ? drafting : null} />
        {footnote?.node}
        {!live && botFeed?.afterTurn(item)}
        {/* 跑着的这一回合还没说完，尾上的操作等它收口再出（run-5）。「N 条记录」是那一排里的一颗，
            摊开的流水在它下面。 */}
        {!live && <TurnActions item={item} removeInMenu={!head} markdown={item.markdown} usage={item.usage} onFork={onFork} onAskSideChat={onAskSideChat}
          records={receipts?.length ? <TurnReceiptsToggle count={receipts.length} open={log.open} onToggle={log.toggle} logId={log.logId} /> : undefined} />}
        {!live && receipts && <TurnReceiptLog receipts={receipts} open={log.open} logId={log.logId} />}
        {/* 还在说的那一回合没有尾栏，记录先单独挂在正文下面（同样指到才出）。 */}
        {live && receipts && receipts.length > 0 && <TurnReceipts receipts={receipts} />}
      </div>
    </article>
  );
}

function UserMessage({
  item,
  preserveSystemStyle = false,
  onReuse,
}: {
  item: Extract<ConversationItem, { kind: "user" }>;
  preserveSystemStyle?: boolean;
  onReuse?: (input: ReusableInput) => void;
}) {
  const custom = useContext(BotFeedContext)?.input(item);
  if (custom) return custom;
  if (item.isAnswer || isQuestionAnswer(item.text)) return <AnsweredQuestionMessage text={item.text} id={item.id} at={item.at} deletable={item} attachments={item.attachments} />;
  const bySystem = !!item.bySystem;
  const reviewPrompt = isReviewSystemPrompt(item.text);
  if (bySystem && (!preserveSystemStyle || monitorWakeInput(item)) && !reviewPrompt) {
    return <SystemAuthoredMessage item={item} />;
  }
  return <UserBubble id={item.id} author={bySystem ? "系统" : "你"} text={item.text} attachments={item.attachments} at={item.at} bySystem={bySystem} deletable={item} onReuse={onReuse} />;
}

/**
 * 原始需求：任务正文画成会话的第一颗气泡。它是任意一段需求文字，不是会话里的协议消息——
 * 正文碰巧以「【答复】」开头也不当答复卡、不当系统代写，直接走普通气泡；谁说的照任务来源写，
 * 没有删除（它不在会话正文里）。
 */
function RequirementMessage({ requirement, onReuse }: {
  requirement: { text: string; at?: string | null; origin?: TaskCreationOrigin | null };
  onReuse?: (input: ReusableInput) => void;
}) {
  return <UserBubble id={REQUIREMENT_INPUT_ID} author={requirementAuthor(requirement.origin)} text={requirement.text} attachments={[]} at={requirement.at ?? undefined} onReuse={onReuse} />;
}

function UserBubble({ id, author, text, attachments, at, bySystem = false, deletable, onReuse }: {
  /** 条目 id：左侧输入导航按它找到这颗气泡。 */
  id: string;
  author: string;
  text: string;
  attachments: readonly string[];
  at?: string;
  bySystem?: boolean;
  deletable?: DeletableItem;
  /** 放回对话框改了再发。系统代写的、页面批注批次（截图与页面数据放不回文字框）不给。 */
  onReuse?: (input: ReusableInput) => void;
}) {
  // 刚发出去的那一句上移 4px 淡入（run-1）；页面打开时已经在的不动。
  const [fresh] = useState(() => !!at && Date.now() - Date.parse(at) < 5000);
  const parsed = parseAttachmentText(text);
  const displayBody = annotationBatchDisplayText(parsed.body) ?? parsed.body;
  const paths = [...parsed.paths, ...attachments];
  const reusable = !bySystem && displayBody === parsed.body && (!!parsed.body || paths.length > 0);
  return (
    <article className={`task-message task-message--user${bySystem ? " is-system-authored" : ""}${fresh ? " is-fresh" : ""}`}>
      <div className="task-user-bubble" {...conversationInputAnchor(id)}>
        <header>
          <b>{author}</b>
          {at && <time>{formatInstant(at)}</time>}
          {displayBody && (
            <CopyButton value={displayBody} ariaLabel="复制这条回复" icon />
          )}
          {onReuse && reusable && <ReuseInputButton onReuse={() => onReuse({ source: id, text: parsed.body, paths })} />}
          {deletable && <DeleteMessageButton item={deletable} />}
        </header>
        {displayBody && (bySystem ? <MarkdownBody text={displayBody} /> : <MessageText text={displayBody} />)}
        <MessageAttachments paths={paths} />
      </div>
    </article>
  );
}

export function ConversationFeed({
  task,
  requirement,
  items: feedItems,
  loading,
  error,
  sessions,
  forkBlockedReason,
  footer,
  onForkReply,
  onAskSideChat,
  reviews,
  discussions,
  advices,
  adviceActions,
  onOpenReviewPanel,
  onOpenMonitorPanel,
  onOpenTask,
  conflictActions,
  reviewRetry,
  turnRetry,
  questionHistory,
  liveQuestionHistory,
  historyReady = true,
  bodyReady = true,
  onDeleteMessage,
  onDeleteDiscussion,
  onReuseInput,
  asides,
  drafting,
}: {
  task: TaskListItem;
  /**
   * 原始需求（任务正文、创建时刻、谁建的）。会话正文里没有它，这里在最顶上补画第一颗气泡，
   * 左侧输入导航也靠它排出第一格；列表项不带正文，拿不到就既不画也不排。
   */
  requirement?: { text: string; at?: string | null; origin?: TaskCreationOrigin | null } | null;
  items: ConversationItem[];
  /** 每条会话此刻正在生成的那一步（useConversation 的 drafting）。 */
  drafting?: ReadonlyMap<string, DraftingEvent>;
  sessions?: Session[];
  loading: boolean;
  error: Error | null;
  forkBlockedReason?: string | null;
  footer?: React.ReactNode;
  onForkReply?: (replyId: string) => void;
  /** 回合尾「更多」里的「在侧聊里问这一段」。不给就没有这一项（没有侧聊的视图）。 */
  onAskSideChat?: (quote: string) => void;
  /** 自由派审的落盘记录：折叠卡靠它反查报告的 runId（旁注里只有轮号）。 */
  reviews?: readonly FreeReviewRun[] | null;
  /** 这条任务上的讨论（落盘记录）：一场折成一颗讨论气泡，靠它配。 */
  discussions?: readonly TaskDiscussion[] | null;
  /** 这条任务上每一次请顾问（落盘记录）：一次折成一颗顾问气泡，靠它配。 */
  advices?: readonly ReviewAdvice[] | null;
  /** 那颗气泡上此刻给哪几颗键（推翻、再请一次）。不给就一颗都没有（只读视图）。 */
  adviceActions?: (advice: ReviewAdvice) => AdviceBubbleActions;
  /**
   * 打开右侧审查格的那一轮：会话里那颗审查结论 / 辩论气泡被点了。不给（只读的会话视图、团队时间线
   * 都没有那块面板）就在气泡下面就地摊开，不给一颗点了没反应的键。
   */
  onOpenReviewPanel?: (target?: ReviewTarget) => void;
  /** 哨兵那几句旁注点过去打开右侧哨兵格的那一张卡（null = 认不出是哪一个）。不给就在原处摊开原文。 */
  onOpenMonitorPanel?: (monitorId: string | null) => void;
  /** 「在等前置」那一行点名字时打开那条任务。 */
  onOpenTask?: (taskId: string) => void;
  /** 「和 main 有冲突」旁的「解决」、前置合不到一起时的「再解一次」。不给就只说不给键（只读视图）。 */
  conflictActions?: ConflictActions;
  /** 此刻能「继续本轮审查」的那一轮和那个动作（审查格主按钮同一份）。不给 = 尾注上不挂。 */
  reviewRetry?: ReviewRetryAction | null;
  /** 此刻能「重试这一回合」的那条会话和那个动作（turnRetry.ts）。不给 = 失败那句话后面不挂。 */
  turnRetry?: TurnRetryAction | null;
  questionHistory?: QuestionRecord[];
  liveQuestionHistory?: boolean;
  /**
   * 会话正文已经读完、且读的就是当前这个任务。
   * 「哪些问答记录还没在正文里出现」只有这时候才算得准——正文还没到位时
   * 每一条记录都像是没出现过，补渲染会把整段历史当成卡片糊在屏幕上。
   */
  historyReady?: boolean;
  /**
   * 这个任务的会话正文已经读完过一轮（读失败也算读完）。被挡回操作的记录走另一个接口、
   * 回来得比正文快得多；正文还没到手时把它们先铺出来，屏幕上就只剩那几条旁注，看着像
   * 「这个任务的全部历史」，还把「正在读取会话…」挤掉了。重读时不翻回 false。
   */
  bodyReady?: boolean;
  /** 删掉一条已落盘的消息。不给就一颗删除按钮都不出（正在跑、团队/研讨任务、只读视图）。 */
  onDeleteMessage?: (sources: ConversationSource[]) => Promise<void>;
  /** 删掉说完了的一整场讨论（发起那一句、讨论气泡、合稿）。给不给同上。 */
  onDeleteDiscussion?: (discussionId: string) => Promise<void>;
  /** 你发的那几句（含原始需求）放回对话框改了再发。不给就不出这颗键（没有对话框的视图）。 */
  onReuseInput?: (input: ReusableInput) => void;
  /** 不在会话正文里、按时刻插进来的那几样（你派出去的那一句小灰字……，见 feedAsides.ts）。 */
  asides?: readonly FeedAside[];
}) {
  const scroll = useRef<HTMLDivElement>(null);
  // 被挡回的用户操作合进同一条任务历史。正文读到手之后**无条件合** —— 「有没有正文」跟「这段历史该不该
  // 可见」没有关系,上一版拿它当判据,任务一跑出正文第一次被拒的记录就再也显示不出来
  // (第 2 轮审查 F4)。合流之后它和会话正文里的 aside 旁注走同一套渲染。
  const { items: noticeItems, remedy: turnRemedy, reload: reloadNotices } = useRejectionNotices(task.id);
  // 哨兵叫醒那几下并回等它的那一回合（feed-7，见 monitorWakeTurns）。
  const items = useMemo(
    () => foldMonitorWakes(bodyReady ? mergeNoticeItems(feedItems, noticeItems) : feedItems),
    [bodyReady, feedItems, noticeItems],
  );
  const requirementText = requirement?.text;
  const requirementAt = requirement?.at;
  const inputs = useMemo(
    () => conversationInputs(requirementText === undefined ? null : { text: requirementText, at: requirementAt }, items),
    [items, requirementAt, requirementText],
  );
  const activityPhase = runActivityPhase(task.status, runActivityTail(items));
  // 还没开口就先生成起一大步来（一上来就写长文件）：进行条那一行直接说它在写什么。
  const liveActor = liveRunActor(sessions ?? []);
  const liveDraft = liveActor ? drafting?.get(liveActor.id) : undefined;
  const queuedCopy = task.status === "queued"
    ? runActivityCopy({ status: task.status, mode: task.mode, phase: activityPhase ?? undefined, queuePosition: task.queuePosition })
    : null;
  // 一轮异常结束：那一回合尾注里的一句（刷新以后从会话行认出来的，见 turnFailure）。此刻能重试的
  // 那一回合必定有这一句，「重试这一回合」就挂在它后面。
  const crashed = crashedTurns(items, turnRetry?.sessionId);
  // 一整场辩论折成一行，排在回执归属之前 —— 反过来的话，那七条「轮到 X 发言」会先被
  // conversationSystemRows 收进某一回合的记录里，辩论就再也认不出自己的边界了。
  // 认老记录里「跑了一条命令」那一句的成败时，拿这个任务工作流里写的命令逐字对。
  const noticeContext: NoticeContext = {
    commands: task.workflow?.steps.flatMap((step) => step.kind === "command" ? [step.p.cmd] : []),
  };
  const feedRows = conversationFeedRows(items, { reviews });
  // 还没出结论的那一轮此刻怎么样（reviewProgress）：它是会话里最后一件事才算「此刻」。
  const lastFeedRow = feedRows.at(-1);
  const currentLaneId = lastFeedRow?.kind === "review-lane" && !lastFeedRow.complete ? lastFeedRow.id : null;
  const progressOf = (lane: ConversationReviewLane) => reviewProgress(lane, task, lane.id === currentLaneId);
  // 那颗气泡在跑时它就是此刻「活的」那一个：底下不再另起一行进行条。
  const reviewRunning = lastFeedRow?.kind === "review-lane" && lastFeedRow.id === currentLaneId && progressOf(lastFeedRow).phase === "running";
  // 没出结论的那几轮为什么没出：按轮次身份从审查状态取，贴在那颗结论气泡下面（reviewNoVerdictCause）。
  const causes = laneNoVerdicts(feedRows, reviews);
  // 此刻挂着动作的那几句（等你裁定、继续本轮审查、重试这一回合）：尾注里各占一个位置，不被挤掉。
  const actions = footnoteActions({ items, task, reviews, causes, crashed, reviewRetry, turnRetry });
  // 另有一处看得见的那几道题：提问那一轮的结算说明对的是它们时就不再抄一遍（isUnshownNotice）。
  // 跟答过的气泡读同一份合并后的问答历史，补读、推送、删除一到两边同时变（useQuestionHistory.ts）。
  const history = useQuestionHistory(task.id, questionHistory, liveQuestionHistory);
  const onScreen = questionsOnScreen(task, history.records);
  // 等着的那一批派出去的那几条由问答记录自己画（QuestionHistory.tsx），宿主按子任务列表给的同一句不再重复。
  const launched = new Set(history.records.flatMap((record) => dispatchLaunchOf(record)?.map((launch) => launch.id) ?? []));
  const messages = items.flatMap((item) => item.kind === "user" ? [item] : []);
  const pairing = pairHistory(history.records, messages);
  const said = [...messages, ...(historyReady ? pairing.unpaired.map((record) => ({ text: record.reply, at: record.answeredAt })) : [])];
  const shownAsides = [
    ...(asides ?? []).filter((aside) => !aside.dispatchedTaskId || !launched.has(aside.dispatchedTaskId)),
    ...(historyReady ? looseAnswerAsides(pairing) : []),
  ];
  const { rows, receipts, footnotes } = conversationSystemRows(
    conversationAdviceRows(conversationDiscussionRows(conversationDebateRows(feedRows, { reviews }), { discussions }), { advices }),
    { failures: crashed, context: noticeContext, causes, held: actions.held, onScreen },
  );
  const lastRow = rows.at(-1);
  // 顾问那颗在看的时候也一样：它就是此刻「活的」那一个。
  const adviceRunning = lastRow?.kind === "advice-lane" && lastRow.advice?.status === "running";
  // 一轮审查里（审查者气泡下面摊开的那一轮、记录里点开的那一轮）的旁注同样记在审查者
  // 那一回合上（见 laneReceipts）。
  const shownLanes: ConversationReviewLane[] = [
    ...rows.flatMap((row) => row.kind === "review-lane" ? [row] : row.kind === "verdict" ? [row.lane] : []),
    ...[...receipts.values(), ...rows.flatMap((row) => row.kind === "footnote" ? [row.receipts] : [])]
      .flatMap((list) => list.flatMap((receipt) => receipt.lane ? [receipt.lane] : [])),
  ];
  const lanes = new Map(shownLanes.map((lane) => [lane.id, laneReceipts(lane, actions.held)] as const));
  const laneViews = [...lanes.values()];
  const receiptsOf = (id: string) => receipts.get(id) ?? laneViews.find((lane) => lane.receipts.has(id))?.receipts.get(id);
  const footnoteOf = (id: string) => footnotes.get(id) ?? laneViews.find((lane) => lane.footnotes.has(id))?.footnotes.get(id);
  const wakeReplies = monitorWakeReplyIds(items);
  // 「执行者驳回了，现在由你裁定」那一句留到裁完为止：它说的是此刻的状态。裁定本身在回复框顶上那一行，
  // 这里不再挂「去裁定」把人送去别处（用户 2026-11-15）。
  // 尾注里「等你裁定」那一句的点只说现在：裁定过的、后来又驳回过一次的、任务已经裁不了的，都不再是
  // 要你拍板的事。
  const settleDisputes = (footnote: TurnFootnote | undefined): TurnFootnote | undefined => footnote && {
    ...footnote,
    parts: footnote.parts.map((part) => part.view.dispute && part.id !== actions.standingDisputeId
      ? { ...part, view: { ...part.view, tone: "neutral" as const } } : part),
  };
  // 「重试这一回合」挂在那一回合尾注里说它没办成的那一句后面。认不出那一句时挂在最后一句后面：
  // 能重试时页面上一定要有这个入口。
  const turnRetryPartOf = (footnote: TurnFootnote) => footnote.id !== actions.retryTurnFootnoteId ? null
    : footnote.parts.find((part) => part.id === actions.retryFailureId)
      ?? footnote.parts.findLast((part) => part.view.topic === "failure") ?? footnote.parts.at(-1) ?? null;
  const isRetryable = (part: FootnotePart, footnote: TurnFootnote) => (part.kind === "cause" && part.id === actions.retryCauseId)
    || (part.kind === "event" && part.id === actions.retryEventId)
    || turnRetryPartOf(footnote) === part;
  // 辩论气泡：辩的就是此刻等裁定的那一条时写「收尾 · 立场」那一句。
  const openTarget = reviewLocked(task) ? null : openDisputeTarget(reviews);
  const panelSources = reviewPanelSources(task.workflowMode);
  const hiddenTimes = new Set<string>();
  for (let index = 1; index < items.length; index += 1) {
    const item = items[index]!;
    const previous = items[index - 1]!;
    if (
      item.kind === "agent"
      && item.continuation
      && item.at
      && previous.kind === "event"
      && previous.variant === "note"
      && previous.at === item.at
    ) hiddenTimes.add(item.id);
  }

  // 旁注点过去去哪儿（驳回 → 审议格那一轮，哨兵 → 哨兵格那一张，见 noticeLinks）。
  const linkTargets: NoticeLinkTargets = { workflowMode: task.workflowMode, reviews, onOpenReviewPanel, onOpenMonitorPanel };
  const linkFor = (item: ConversationEventItem) => noticeLink(item, linkTargets);
  const keys = conversationKeys(items);
  const renderItem = (
    item: ConversationItem,
    preserveSystemStyle = false,
    laneRole?: ReviewLaneMessageRole,
  ) => {
    if (item.kind === "agent") {
      const footnote = settleDisputes(footnoteOf(item.id));
      return (
        <AgentMessage
          key={keys.get(item.id) ?? item.id}
          item={item}
          // 审查会话、团队执行者的发言都挂在**自己那个任务**上，工作目录各是各的；
          // 会话行缺失（记录读不全）时才退到当前任务。
          taskId={item.session?.taskId ?? task.id}
          wakeReply={wakeReplies.has(item.id)}
          hideTime={hiddenTimes.has(item.id)}
          laneRole={laneRole}
          onFork={onForkReply && !loading && !error && !forkBlockedReason && canForkReply(item) ? () => onForkReply(item.id) : undefined}
          onAskSideChat={onAskSideChat}
          taskActive={task.status === "running" || task.status === "queued"}
          receipts={receiptsOf(item.id)}
          drafting={item.endedAt ? null : drafting?.get(item.sessionId) ?? null}
          footnote={footnote?.parts.length
            // 点得过去的那几句也进签名：审查记录晚到一步才认得出驳回是哪一场，那一回合得跟着重画。
            ? { node: renderFootnote(footnote), key: footnoteKey(footnote, `${footnote.parts.some((part) => isRetryable(part, footnote)) ? "retry" : ""}:${footnote.parts.map((part) => part.kind === "event" && noticeLink(part.item, linkTargets) ? 1 : 0).join("")}`) }
            : undefined}
        />
      );
    }
    if (item.kind === "user") {
      return <UserMessage key={keys.get(item.id) ?? item.id} item={item} preserveSystemStyle={preserveSystemStyle} onReuse={onReuseInput} />;
    }
    // 辩论兜底那一路不经过 conversationSystemRows，不画的那几种旁注（isUnshownNotice）在这里同样拿掉。
    if (isUnshownNotice(item.text, onScreen)) return null;
    if (preserveSystemStyle) {
      return (
        <p
          className={`conversation-note${item.tone === "error" ? " is-error" : ""}${item.tone === "notice" ? " is-notice" : ""}${item.verify ? " is-verify" : ""}`}
          key={item.id}
        >
          {item.text}
          {item.at && <time>{formatInstant(item.at)}</time>}
          <DeleteMessageButton item={item} />
        </p>
      );
    }
    // 走到这里的只有归属之外单独摆的那几条（辩论兜底以外不会发生）：同一种小灰字。
    const view = noticeView(item, noticeContext);
    if (view.tier === "reply") return <CommandReply key={item.id} item={item} view={view} />;
    return renderFootnote({ id: item.id, live: false, parts: [{ kind: "event", id: item.id, at: item.at, view, item }] }, "standalone");
  };
  // 一轮审查就地摊开时的经过：那一轮里的旁注照样记在审查者那一回合上。
  const renderLaneRows = (lane: ConversationReviewLane) => {
    const roles = reviewLaneMessageRoles(lane);
    return lanes.get(lane.id)!.rows.map((entry) => entry.kind === "item"
      ? renderItem(entry.item, true, roles.get(entry.item.id))
      : entry.kind === "reply"
        ? <CommandReply key={entry.id} item={entry.item} view={entry.view} />
        : renderFootnoteRow(entry));
  };
  const renderFootnote = (footnote: TurnFootnote, placement?: "standalone" | "trailing") => (
    <FootnoteLine key={footnote.id} footnote={footnote} placement={placement}
      linkFor={(part) => part.kind === "event" ? noticeLink(part.item, linkTargets) : null}
      actionFor={(part) => turnRetry && turnRetryPartOf(footnote) === part ? <RetryCta label="重试这一回合" run={turnRetry.run} blocked={turnRetry.blocked} />
          : isRetryable(part, footnote) && reviewRetry ? <RetryCta label="继续本轮审查" run={reviewRetry.run} blocked={reviewRetry.blocked} /> : null} />
  );
  // 「N 条记录」里那一轮审查点开去哪儿：跟审查结论那颗气泡同一套。
  const receiptReview: ReceiptReview = {
    taskId: task.id,
    reviewOpener: (lane) => laneRoundOpener(lane, task.workflowMode, onOpenReviewPanel),
    renderLane: renderLaneRows,
    linkFor,
  };
  // 前面没有回合可挂的那几句：留在原处，同一种小灰字；它们的记录跟在后面。
  const renderFootnoteRow = (row: ConversationFootnoteRow) => row.footnote.parts.length ? (
    <div className="footnote-row" key={row.id}>
      {renderFootnote(settleDisputes(row.footnote)!, "standalone")}
      <TurnReceipts receipts={row.receipts} />
    </div>
  ) : <TurnReceipts key={row.id} receipts={row.receipts} standalone />;

  return (
    <QuestionHistoryProvider history={history} pairing={pairing} onOpenTask={onOpenTask}>
    <MessageDeleteProvider onDelete={onDeleteMessage} onDeleteDiscussion={onDeleteDiscussion}>
    <ReceiptReviewContext.Provider value={receiptReview}>
    <ImagePreviewGroup isolated>
      <div className="conversation-scroll-region task-conversation-wrap">
        <div className="task-conversation" ref={scroll}>
          {requirement && inputs[0]?.id === REQUIREMENT_INPUT_ID && <RequirementMessage requirement={requirement} onReuse={onReuseInput} />}
          {interleaveAsides(rows, shownAsides, feedRowAt).map(({ row, aside }) => {
            if (aside) return <Fragment key={aside.key}>{aside.node}</Fragment>;
            if (row.kind === "item") return renderItem(row.item);
            if (row.kind === "system-action") {
              return <SystemAuthoredMessage key={row.id} item={row.item} related={row.related} />;
            }
            if (row.kind === "footnote") return renderFootnoteRow(row);
            if (row.kind === "reply") return <CommandReply key={row.id} item={row.item} view={row.view} />;
            if (row.kind === "verdict") {
              // 跟它还没出结论时是同一颗气泡（同一个 key）：原地换字，摊开着的照旧摊开。
              return (
                <ReviewBubble key={row.lane.id} lane={row.lane} live={row.live} taskId={task.id}
                  onOpenRound={laneRoundOpener(row.lane, task.workflowMode, onOpenReviewPanel)} renderLane={renderLaneRows}
                  trailing={renderFootnote(settleDisputes(row.footnote)!, "trailing")} />
              );
            }
            if (row.kind === "debate-lane") {
              const target = row.candidate && { runId: row.candidate.runId, round: row.candidate.round };
              return (
                <DebateBubble
                  key={row.id}
                  row={row}
                  task={task}
                  reviews={reviews}
                  awaiting={sameDisputeTarget(openTarget, target)}
                  onOpenRound={onOpenReviewPanel && target && reviewTargetLocatable({ source: "free", ...target }, panelSources) ? onOpenReviewPanel : undefined}
                  fallback={row.items.map((item) => renderItem(item, true))}
                />
              );
            }
            if (row.kind === "discussion-lane") {
              const topic = row.discussion?.topic;
              const deletable = row.discussion && !discussionLive(row.discussion) ? { discussionId: row.discussion.id } : undefined;
              return (
                <Fragment key={row.id}>
                  {topic && <UserBubble id={`${row.id}:topic`} author="你" text={topic} attachments={row.discussion!.attachments ?? []} at={row.discussion!.startedAt} deletable={deletable} />}
                  <DiscussionBubble row={row} task={task} fallback={row.items.map((item) => renderItem(item, true))}
                    onOpen={onOpenReviewPanel && panelSources.has("free")
                      ? (discussionId) => onOpenReviewPanel({ source: "free", runId: null, round: null, discussionId }) : undefined} />
                </Fragment>
              );
            }
            if (row.kind === "advice-lane") {
              const note = row.advice?.userNote;
              return (
                <Fragment key={row.id}>
                  {note && <UserBubble id={`${row.id}:note`} author="你" text={note} attachments={[]} at={row.advice!.createdAt} />}
                  <AdviceBubble row={row} task={task} advices={advices} current={row === lastRow}
                    answered={!!row.advice && adviceAnswerShown(row.advice, said)}
                    actions={row.advice && adviceActions?.(row.advice) || { overturn: null, again: null }}
                    fallback={row.items.map((item) => renderItem(item, true))} />
                </Fragment>
              );
            }
            // 收了口的审查轮不在这里（它是上面那一行审查结论）；走到这里的是还没出结论的那一轮。
            const tail = laneTailFootnote(lanes.get(row.id)!);
            return (
              <ReviewBubble key={row.id} lane={row} progress={progressOf(row)} taskId={task.id} renderLane={renderLaneRows}
                trailing={tail ? renderFootnote(settleDisputes(tail)!, "trailing") : undefined} />
            );
          })}
          {/* 等它开口的那一段只有一行进行条（run-2）；排着队时字不动，原因指上去看。 */}
          {activityPhase && !loading && !error && !reviewRunning && !adviceRunning && (task.status === "queued"
            ? <LiveStrip still since={null} text={queuedCopy?.title ?? "排着队"} tip={queuedCopy?.detail} />
            : <LiveStrip since={task.liveSince} agent={liveActor?.agentType}
                text={liveDraft ? draftingLabel(liveDraft) : task.mergeConflict?.handoff?.state === "working" ? RESOLVING_TEXT : undefined} />)}
          {task.mergeConflict && !activityPhase && !reviewRunning && !adviceRunning && !task.question && bodyReady && (
            <ConflictLine conflict={task.mergeConflict} onResolve={conflictActions?.resolve} />
          )}
          {/* 正文一条都没读下来时这里是空的，但那不是「还没开始跑」——`forkBlockedReason`
              在场就说明读挂了，再劝用户点运行是把失败说成了空会话。 */}
          {task.status === "backlog" && (task.prerequisites?.waiting || task.prerequisites?.blocked) && !activityPhase && (
            <PrerequisiteWait view={task.prerequisites} onOpenTask={onOpenTask} onRetryConflict={conflictActions?.retry} />
          )}
          {!items.length && !rows.length && !shownAsides.length && !loading && !error && !forkBlockedReason && !activityPhase
            && !(task.status === "backlog" && (task.prerequisites?.waiting || task.prerequisites?.blocked)) && (
            <div className="task-conversation-empty">
              <File size={20} aria-hidden="true" />
              <p>点击「运行」开始，执行输出会实时显示在这里。</p>
            </div>
          )}
          {loading && !items.length && <p className="task-conversation-note"><NaviLoader />正在读取会话…</p>}
          {forkBlockedReason && <p className="task-conversation-error" role="status">{forkBlockedReason}</p>}
          {error && <p className="task-conversation-error">{error.message}</p>}
          {/* 回合占位占着不动时,界面上得真有那个开关 —— 不然诊断说了「手动放开」,用户
              却只能去点运行,而那条路只会继续被挡回。 */}
          {turnRemedy === "reclaim-turn" && <ReclaimTurnSwitch key={task.id} taskId={task.id} onDone={reloadNotices} />}
          {historyReady && <QuestionHistoryError />}
          {footer}
        </div>
        <ConversationScrollControls scrollRef={scroll} resetKey={task.id} tailKey={conversationTailKey(items)} inputs={inputs} revealReady={bodyReady} />
      </div>
    </ImagePreviewGroup>
    </ReceiptReviewContext.Provider>
    </MessageDeleteProvider>
    </QuestionHistoryProvider>
  );
}
