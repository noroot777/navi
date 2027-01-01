import { useContext, useMemo, useRef, useState, type ReactNode } from "react";
import type { ProjectView, Task, TaskListItem } from "@navi/shared";
import { botAgentTypes, BOT_COMPACT_FOCUS_MAX, splitBotTaskRefs, type BotView } from "@navi/shared/bot";
import type { TimelineNotice } from "@navi/shared/timeline-notice";
import { Broom, Stack } from "@phosphor-icons/react";
import { api } from "../lib/api.ts";
import type { Notify } from "../lib/notify.ts";
import { TaskContentShown, useViewingTask } from "../lib/taskViewing.ts";
import { useConversation } from "../lib/useConversation.ts";
import { useHostInfo } from "../lib/useHostInfo.ts";
import { useSkills } from "../lib/useSkills.ts";
import { blocker, shown, useTaskActions } from "../lib/useTaskActions.ts";
import { endedMonitorIds, trayMonitors } from "../monitors/monitorTray.ts";
import { useTaskMonitors } from "../monitors/useTaskMonitors.ts";
import { TaskRefNode, TaskRefProvider } from "../components/markdownTaskRefs.tsx";
import { ConversationFeed } from "../task-detail/ConversationFeed.tsx";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import type { ConversationItem } from "../task-detail/conversationModel.ts";
import { ReplyBox } from "../task-detail/ReplyBox.tsx";
import type { AskCopy } from "../task-detail/replyBoxProps.ts";
import { BotAvatar } from "./BotAvatar.tsx";
import { BotFeedContext, type BotFeed } from "./botFeedContext.ts";
import { BotCutLine, BotMemoryLine, botInputRow, wakeReports } from "./botFeedParts.tsx";
import { botReplySend } from "./botReplySend.ts";
import type { MonitorSpot } from "./BotMonitorPanel.tsx";
import { BotSidePanel } from "./BotSidePanel.tsx";
import type { BotPanelKind } from "./BotSidebarPanel.tsx";
import { BotTaskCard, useTaskLookup } from "./BotTaskCard.tsx";
import { jumpToConversation, type ConversationSpot } from "./conversationJump.ts";
import { memoryTurnKey, useBotMemoryTurns, useBotTask } from "./useBotData.ts";
import { useMarkBotRead } from "./useBotUnread.ts";

// Bot 的对话页（docs/bots.md §2、§7）：会话流、回复框都是任务页那一套（对话本身就是一条任务），换上 Bot 的样子 ——
// 派出的任务画成卡片、压缩 / 清空处一条细线、定时和任务回报引起的回合写明缘由、记住了几条记忆留一行淡字；
// 回复框那颗胶囊改的是 Bot 自己用谁（同设置里那一项），`@` 的执行器只管这句话派出去的任务。

const ASK_COPY: AskCopy = {
  send: (who) => `发送 · 派给 ${who}`,
  placeholder: (who) => `这句话派出去的任务交给 ${who}…`,
  label: (who) => `这句话派出去的任务交给 ${who}`,
};

type CutItem = Extract<ConversationItem, { kind: "event" }> & { notice: Extract<TimelineNotice, { kind: "context.cut" }> };
const isCut = (item: ConversationItem): item is CutItem => item.kind === "event" && item.notice?.kind === "context.cut";

export function BotConversation({ bot, header, projects, allTasks, panel, onPanel, onOpenTask, onBotUpdated, notify }: {
  bot: BotView;
  /** 单栏布局没有 Bot 那一栏：顶行和工具条摆在对话页顶上。 */
  header?: ReactNode;
  projects: ProjectView[];
  allTasks: TaskListItem[];
  panel: BotPanelKind | null;
  onPanel: (panel: BotPanelKind | null) => void;
  onOpenTask: (task: TaskListItem) => void;
  onBotUpdated: (bot: BotView) => void;
  notify: Notify;
}) {
  const task = useBotTask(bot.taskId);
  // 正开着这个对话：它说完了不弹系统通知（lib/systemNotify.ts）。
  useViewingTask(bot.taskId);
  return task
    ? <BotConversationView key={bot.id} bot={bot} header={header} task={task} projects={projects} allTasks={allTasks} panel={panel} onPanel={onPanel}
      onOpenTask={onOpenTask} onBotUpdated={onBotUpdated} notify={notify} />
    : <section className="bot-page" aria-label={bot.name}><div className="bot-page-main">{header}</div></section>;
}

function BotConversationView({ bot, header, task, projects, allTasks, panel, onPanel, onOpenTask, onBotUpdated, notify }: {
  bot: BotView;
  header?: ReactNode;
  task: Task;
  projects: ProjectView[];
  allTasks: TaskListItem[];
  panel: BotPanelKind | null;
  onPanel: (panel: BotPanelKind | null) => void;
  onOpenTask: (task: TaskListItem) => void;
  onBotUpdated: (bot: BotView) => void;
  notify: Notify;
}) {
  const contentShown = useContext(TaskContentShown);
  const conversation = useConversation(task.id);
  // 看到了第几轮认正文自己摆到的那一轮（布局收没收起、页面在不在前台由 hook 自己看）。
  useMarkBotRead(task.id, conversation.shownThrough);
  const actions = useTaskActions(task.id);
  const memoryTurns = useBotMemoryTurns(bot.id);
  const monitors = useTaskMonitors(task.id);
  const live = useMemo(() => trayMonitors(monitors.monitors), [monitors.monitors]);
  const ended = useMemo(() => endedMonitorIds(monitors.monitors, monitors.listed), [monitors.monitors, monitors.listed]);
  const [monitorSpot, setMonitorSpot] = useState<MonitorSpot | null>(null);
  const openMonitors = (monitorId: string | null) => {
    setMonitorSpot(monitorId ? { monitorId } : null);
    onPanel("monitors");
  };
  const host = useHostInfo();
  const skills = useSkills({ agentType: task.agentType, projectId: task.projectId, enabled: true });
  const [contextDialog, setContextDialog] = useState<"compact" | "clear" | null>(null);

  // 细线不进会话正文：它们按时刻插在两段对话之间，不归任何一回合的尾注。
  const items = useMemo(() => conversation.items.filter((item) => !isCut(item)), [conversation.items]);
  const asides = useMemo(() => conversation.items.filter(isCut).map((item) => ({
    key: item.id, at: item.at ?? "", node: <BotCutLine notice={item.notice} />,
  })).filter((aside) => aside.at), [conversation.items]);

  // 正文和回报里提到的任务：现读标题、状态、项目。
  const mentioned = useMemo(() => [...new Set(conversation.items.flatMap((item) =>
    item.kind === "agent" ? splitBotTaskRefs(item.markdown).flatMap((part) => part.kind === "task" ? [part.taskId] : [])
      : item.kind === "user" ? wakeReports(item.text)?.map((report) => report.taskId) ?? [] : []))], [conversation.items]);
  const lookup = useTaskLookup(allTasks, mentioned);
  const card = (taskId: string) => {
    const found = lookup(taskId);
    return <BotTaskCard task={found} project={found ? projects.find((project) => project.id === found.projectId) ?? null : null}
      onOpen={() => { if (found) onOpenTask(found); }} />;
  };

  // 「记住了 N 条」挂在那一回合最后一段回复下面。会话流里收了口的回合是按 props 记住的（ConversationFeed 的
  // AgentMessage），这份上下文一换它们全得重画 —— 所以它只在「哪一段下面挂哪一行」变了时才换，现值从 ref 取。
  const placed = useMemo(() => {
    const ends = new Map<string, string>();
    for (const item of items) {
      const start = item.kind === "agent" ? item.turnStartedAt ?? item.turnKey : null;
      if (item.kind === "agent" && start) ends.set(memoryTurnKey(item.sessionId, start), item.id);
    }
    return new Map([...memoryTurns].flatMap(([key, summary]) => ends.has(key) ? [[ends.get(key)!, summary] as const] : []));
  }, [items, memoryTurns]);
  const placedKey = [...placed].map(([itemId, summary]) => `${itemId}:${summary.added}/${summary.changed}`).join(";");
  const latest = useRef({ placed, onPanel });
  latest.current = { placed, onPanel };
  const avatarKey = JSON.stringify(bot.avatar);
  const feed = useMemo((): BotFeed => ({
    bot: { name: bot.name, avatar: JSON.parse(avatarKey) },
    afterTurn: (item) => {
      const summary = latest.current.placed.get(item.id);
      return summary ? <BotMemoryLine summary={summary} onOpen={() => latest.current.onPanel("memory")} /> : null;
    },
    // 回报里的任务卡片走 TaskRefNode：卡片的现值跟着 TaskRefProvider 变，不用为它换这份上下文。
    input: (item) => botInputRow(item, (taskId) => <TaskRefNode taskId={taskId} />),
  }), [bot.name, avatarKey, placedKey]);

  const jump = (spot: ConversationSpot) => { if (!jumpToConversation(task.id, spot, conversation.items)) notify("那句话已经不在对话里了"); };
  const busy = task.status === "running" || task.status === "queued";

  const runContext = async (kind: "compact" | "clear", focus: string | null) => {
    try {
      const result = kind === "compact" ? await api.compactBotContext(bot.id, focus) : await api.clearBotContext(bot.id);
      notify(result.text);
      setContextDialog(null);
    } catch (reason) {
      notify(reason instanceof Error ? reason.message : String(reason));
    }
  };

  return (
    <section className="bot-page" aria-label={bot.name}>
      <div className="bot-page-main task-detail-main" data-swipe-area={contentShown ? "" : undefined}>
        {header}
        <TaskRefProvider render={card}>
          <BotFeedContext.Provider value={feed}>
            {!items.length && conversation.ready && !busy ? (
              <div className="bot-hello">
                <BotAvatar bot={bot} size="hero" />
                <b>{bot.name}</b>
              </div>
            ) : (
              <ConversationFeed
                task={task}
                items={items}
                asides={asides}
                drafting={conversation.drafting}
                sessions={conversation.sessions}
                loading={conversation.refreshing}
                error={conversation.error}
                bodyReady={conversation.ready}
                historyReady={conversation.transcriptReady}
                onOpenMonitorPanel={openMonitors}
                onOpenTask={(taskId) => { const found = lookup(taskId); if (found) onOpenTask(found); }}
              />
            )}
          </BotFeedContext.Provider>
        </TaskRefProvider>
        <ReplyBox
          task={task}
          tasks={allTasks}
          hasConversation
          conversationItems={conversation.items}
          monitors={{
            live,
            ended,
            running: busy,
            reviewArmed: false,
            onOpen: openMonitors,
            onStop: async (monitor) => {
              try { await api.stopMonitor(monitor.id, `用户在回复框上方点了「${busy ? "停掉" : "不等了"}」`); }
              catch (reason) { notify(reason instanceof Error ? reason.message : String(reason)); }
            },
          }}
          skills={skills.skills}
          askCopy={ASK_COPY}
          standingTypes={botAgentTypes(host?.platform)}
          onSend={botReplySend({ task, conversation, notify })}
          onStop={shown(actions?.stop) ? async () => {
            try { await api.stopTask(task.id); } catch (reason) { notify(reason instanceof Error ? reason.message : String(reason)); }
          } : undefined}
          stopBlocked={blocker(actions?.stop)}
          onStandingExecutorChange={async (next) => {
            onBotUpdated(await api.patchBot(bot.id, { executor: next }));
          }}
          moreItems={[
            { label: "压缩上下文", icon: <Stack size={15} />, disabled: busy, onPick: () => setContextDialog("compact") },
            { label: "清空上下文", icon: <Broom size={15} />, disabled: busy, onPick: () => setContextDialog("clear") },
          ]}
        />
      </div>
      {panel && <BotSidePanel bot={bot} panel={panel} monitors={monitors} monitorSpot={monitorSpot} onClose={() => onPanel(null)} onJump={jump} notify={notify} />}
      {contextDialog && <ContextDialog kind={contextDialog} onClose={() => setContextDialog(null)} onRun={runContext} />}
    </section>
  );
}

function ContextDialog({ kind, onClose, onRun }: {
  kind: "compact" | "clear";
  onClose: () => void;
  onRun: (kind: "compact" | "clear", focus: string | null) => Promise<void>;
}) {
  const [focus, setFocus] = useState("");
  const [busy, setBusy] = useState(false);
  const run = () => { setBusy(true); void onRun(kind, focus.trim() || null).finally(() => setBusy(false)); };
  return kind === "compact" ? (
    <ConfirmDialog title="压缩上下文" message="较早的对话折成摘要，完整记录照旧能往上翻。" confirmLabel="压缩" busy={busy} onClose={onClose} onConfirm={run}>
      <div className="quick-create-fields">
        <label><span>重点（选填）</span>
          <input autoFocus maxLength={BOT_COMPACT_FOCUS_MAX} value={focus} onChange={(event) => setFocus(event.target.value)} /></label>
      </div>
    </ConfirmDialog>
  ) : (
    <ConfirmDialog title="清空上下文" message="从这里起从零开始。记忆、账本、派过的任务都还在，完整记录照旧能往上翻。" confirmLabel="清空" busy={busy} onClose={onClose} onConfirm={run} />
  );
}
