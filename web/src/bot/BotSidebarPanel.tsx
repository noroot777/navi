import type { ProjectView, TaskListItem } from "@navi/shared";
import { splitBotTaskRefs, type BotView } from "@navi/shared/bot";
import { Brain, CalendarDots, ChatCircleDots, Clock, DotsThree, MagnifyingGlass } from "@phosphor-icons/react";
import { SidebarIconButton } from "../workspace/SidebarIconButton.tsx";
import { BotAvatar } from "./BotAvatar.tsx";
import { BotTaskRow, dayLabel } from "./BotTaskCard.tsx";
import { useBotDispatched, useBotLastLine } from "./useBotData.ts";

// 窄栏选中一个 Bot 时右边那一栏（docs/bots.md §7，样机 bot-sidebar/v3）：顶上头像、名字、「…」设置；
// 工具条 = 搜索对话 / 工作回顾 / 记忆 / 定时；第一行是对话（写着最后一句），下面按天列它派过的任务。

/** monitors 不在工具条上：从回复框上方那一行、会话里那一行点进去。 */
export type BotPanelKind = "search" | "memory" | "schedules" | "monitors";

/** 侧栏那一行里的最后一句：任务引用换成任务名，空白并成一个。 */
export function lineText(text: string, titleOf: (taskId: string) => string | undefined): string {
  return splitBotTaskRefs(text).map((part) => part.kind === "text" ? part.text : `「${titleOf(part.taskId) ?? "任务"}」`)
    .join("").replace(/\s+/g, " ").trim();
}

export function BotSidebarPanel({ bot, projects, tasks, selectedTaskId, panel, retroOpen, onConversation, onTask, onSettings, onPanel, onRetro }: {
  bot: BotView;
  projects: ProjectView[];
  tasks: TaskListItem[];
  selectedTaskId: string | null;
  panel: BotPanelKind | null;
  retroOpen: boolean;
  onConversation: () => void;
  onTask: (task: TaskListItem) => void;
  onSettings: () => void;
  onPanel: (panel: BotPanelKind) => void;
  onRetro: () => void;
}) {
  const { days } = useBotDispatched(bot);
  const last = useBotLastLine(bot);
  const titleOf = (taskId: string) => tasks.find((task) => task.id === taskId)?.title
    ?? days.flatMap((day) => day.tasks).find((task) => task.id === taskId)?.title;
  const projectOf = (projectId: string) => projects.find((project) => project.id === projectId) ?? null;
  const onConversationPage = !selectedTaskId && !retroOpen;
  return (
    <div className="bot-panel">
      <div className="workspace-sidebar-top">
        <BotTop bot={bot} panel={onConversationPage ? panel : null} retroOpen={retroOpen} onPanel={onPanel} onRetro={onRetro} onSettings={onSettings} />
      </div>
      <div className="bot-panel-list">
        <button type="button" className={`bot-convo-row${onConversationPage ? " is-on" : ""}`} aria-current={onConversationPage || undefined} onClick={onConversation}>
          <ChatCircleDots size={16} aria-hidden="true" />
          <span>{last ? lineText(last.text, titleOf) : `和 ${bot.name} 说点什么`}</span>
        </button>
        {days.map((day) => (
          <section key={day.day} aria-label={dayLabel(day.day)}>
            <h3 className="bot-panel-day">{dayLabel(day.day)}</h3>
            {day.tasks.map((task) => (
              <BotTaskRow key={task.id} task={tasks.find((row) => row.id === task.id) ?? task} project={projectOf(task.projectId)}
                on={selectedTaskId === task.id} onOpen={() => onTask(tasks.find((row) => row.id === task.id) ?? task)} />
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}

/**
 * 顶行（头像、名字、「…」设置）和工具条。窄栏布局里在侧栏顶上；单栏布局没有这一栏，对话页顶上摆同一份。
 * panel = 此刻按下去的那一项（不在对话页上时没有）。
 */
export function BotTop({ bot, panel, retroOpen, onPanel, onRetro, onSettings }: {
  bot: BotView;
  panel: BotPanelKind | null;
  retroOpen: boolean;
  onPanel: (panel: BotPanelKind) => void;
  onRetro: () => void;
  onSettings: () => void;
}) {
  const tool = (kind: BotPanelKind, label: string, icon: React.ReactNode) => (
    <SidebarIconButton label={label} pressed={panel === kind} onClick={() => onPanel(kind)}>{icon}</SidebarIconButton>
  );
  return (
    <>
      <div className="bot-panel-head">
        <BotAvatar bot={bot} size="head" busy={bot.conversationStatus === "running" || bot.conversationStatus === "queued"} />
        <b>{bot.name}</b>
        <SidebarIconButton label="设置" haspopup="dialog" onClick={onSettings}>
          <DotsThree size={17} weight="bold" aria-hidden="true" />
        </SidebarIconButton>
      </div>
      <div className="workspace-sidebar-tools" role="toolbar" aria-label={`${bot.name} 的工具`}>
        {tool("search", "搜索对话", <MagnifyingGlass size={15} aria-hidden="true" />)}
        <SidebarIconButton label="工作回顾" pressed={retroOpen} onClick={onRetro}>
          <CalendarDots size={15} weight={retroOpen ? "fill" : "regular"} aria-hidden="true" />
        </SidebarIconButton>
        {tool("memory", "记忆", <Brain size={15} aria-hidden="true" />)}
        {tool("schedules", "定时", <Clock size={15} aria-hidden="true" />)}
      </div>
    </>
  );
}
