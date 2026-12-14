import { AssistantIcon } from "../assistant/AssistantIcon.tsx";
import type { HandoffTarget, ProjectView, SidebarLayout, TaskListItem } from "@navi/shared";
import type { BotView } from "@navi/shared/bot";
import type { OutboundBar } from "./OutboundStatusBar.tsx";
import { ListChecks, SidebarSimple } from "@phosphor-icons/react";
import { CommandsLauncher } from "./CommandsLauncher.tsx";
import { ProjectAvatar } from "./ProjectAvatar.tsx";
import { SidebarIconButton } from "./SidebarIconButton.tsx";
import { SidebarBottom, SidebarTools } from "./SidebarParts.tsx";
import { SingleSidebarList, SingleSidebarStub, type SidebarCommands } from "./SingleSidebar.tsx";
import { TaskTree } from "./TaskTree.tsx";
import { BotSidebarPanel, type BotPanelKind } from "../bot/BotSidebarPanel.tsx";
import type { RailSubject } from "./railModel.ts";
import { WorkspaceRail } from "./WorkspaceRail.tsx";
import { TASK_MODE_LABEL, type TaskScope } from "./taskScope.ts";
import { type SidebarSpread } from "./useSidebarSpread.ts";
import { WorkspaceResizeHandle } from "./WorkspaceResizeHandle.tsx";

// 侧栏两种布局（docs/bots.md §7）在这里分岔：窄栏（rail）= 最左一条回答「在看谁」、右边侧栏只属于它；
// 单栏（single）= 一整栏，上面 Bot、下面全部项目。工具条、最底下那一行、任务行都是同一套，只有「在看谁」那一层不同。

export function WorkspaceSidebar({
  layout,
  projects,
  bots,
  subject,
  selectedBotId,
  currentProject,
  scope,
  tasks,
  selectedTaskId,
  selectedRemoteTaskId,
  collapsed,
  spread,
  width,
  onWidthChange,
  onProject,
  onTaskMode,
  onBot,
  onNewBot,
  onTask,
  onRemoteTask,
  onHandoffFinished,
  onQueueChanged,
  outbound,
  onOpenTerminal,
  commands,
  notify,
  onToggleCollapsed,
  onSearch,
  onOpenRecall,
  onNotes,
  onRetro,
  retroOpen,
  onChat,
  chatOpen,
  onAssistant,
  assistantOpen,
  onCreate,
  onCreateIn,
  onNewProject,
  onReorderProjects,
  onSettings,
  botSidebar,
}: {
  layout: SidebarLayout;
  projects: ProjectView[];
  bots: BotView[];
  /** 窄栏布局：最左窄栏选中的那一个，右边这一栏只属于它。 */
  subject: RailSubject;
  /** 单栏布局：Bot 那一节里哪个头像是选中的。 */
  selectedBotId: string | null;
  currentProject: ProjectView | null;
  /** 任务列表看哪些行：当前项目一家，还是「任务模式」——所有项目里在跑和待验收的那些。 */
  scope: TaskScope;
  tasks: TaskListItem[];
  selectedTaskId: string | null;
  selectedRemoteTaskId: string | null;
  collapsed: boolean;
  spread: SidebarSpread;
  width: number;
  onWidthChange: (width: number) => void;
  onProject: (projectId: string) => void;
  onTaskMode: () => void;
  onBot: (botId: string) => void;
  onNewBot: () => void;
  onTask: (task: TaskListItem) => void;
  onRemoteTask: (task: TaskListItem, target: HandoffTarget) => void;
  onHandoffFinished: () => Promise<void> | void;
  onQueueChanged: () => void;
  outbound: OutboundBar;
  onOpenTerminal: (() => void) | null;
  /** 常用命令 ▶ 要的一整套接线;没权限用终端时由 CommandsLauncher 自己收掉。 */
  commands: SidebarCommands;
  notify: (message: string) => void;
  onToggleCollapsed: () => void;
  onSearch: () => void;
  onOpenRecall: () => void;
  onNotes: () => void;
  onRetro: () => void;
  retroOpen: boolean;
  onChat?: () => void;
  chatOpen?: boolean;
  onAssistant?: () => void;
  assistantOpen?: boolean;
  onCreate: () => void;
  /** 单栏布局里项目那一行的「在此项目新建」。 */
  onCreateIn: (projectId: string) => void;
  onNewProject: () => void;
  onReorderProjects: (projectIds: string[]) => void;
  onSettings: () => void;
  /** 窄栏选中 Bot 时右边那一栏的接线：对话那一行、工具条上的面板、「…」设置、点开它派的任务。 */
  botSidebar: {
    panel: BotPanelKind | null;
    onConversation: () => void;
    onPanel: (panel: BotPanelKind) => void;
    onSettings: () => void;
    onTask: (task: TaskListItem) => void;
  };
}) {
  const single = layout === "single";
  const taskMode = scope.kind === "tasks";
  const bot = !single && subject.kind === "bot" ? bots.find((item) => item.id === subject.botId) ?? null : null;
  const rail = (footer?: React.ReactNode) => (
    <WorkspaceRail
      projects={projects}
      bots={bots}
      tasks={tasks}
      subject={subject}
      footer={footer}
      onTaskMode={onTaskMode}
      onBot={onBot}
      onNewBot={onNewBot}
      onProject={onProject}
      onNewProject={onNewProject}
      onReorderProjects={onReorderProjects}
      onSettings={onSettings}
    />
  );
  // 收起：窄栏布局只剩窄栏，单栏布局只剩一条同宽的竖条。原来收起那一列上的几样沉到它底下：展开键、
  // 常用命令（不然侧栏一收，▶ 和快捷键 G C 就一起没了去处）、助手。
  if (collapsed) {
    const footer = (
      <>
        <CommandsLauncher
          currentProject={currentProject}
          canUseTerminal={commands.canUseTerminal}
          collapsed
          openSignal={commands.openSignal}
          onOpenCommandLog={commands.onOpenCommandLog}
          onManageCommands={commands.onManageCommands}
          notify={notify}
        />
        {onAssistant && (
          <SidebarIconButton className="workspace-assistant-entry" label="Navi 助手" placement="right" pressed={!!assistantOpen} onClick={onAssistant}>
            <AssistantIcon size={18} filled={assistantOpen} />
          </SidebarIconButton>
        )}
        <SidebarIconButton label="展开侧边栏" placement="right" onClick={onToggleCollapsed}>
          <SidebarSimple size={17} weight="bold" aria-hidden="true" />
        </SidebarIconButton>
      </>
    );
    return single ? <SingleSidebarStub footer={footer} onSettings={onSettings} /> : rail(footer);
  }

  const tools = (newLabel: string) => (
    <SidebarTools spread={spread} tasks={tasks} scope={scope} newLabel={newLabel} onOpenRecall={onOpenRecall}
      onSearch={onSearch} onNotes={onNotes} onRetro={onRetro} retroOpen={retroOpen} onCreate={onCreate} />
  );
  const treeProps = {
    projects, scope, tasks, selectedTaskId, selectedRemoteTaskId, spread, onTask, onRemoteTask,
    onHandoffFinished, onQueueChanged, outbound, notify, bots, onBot,
  };
  // 窄栏布局：右边这一栏只属于选中的那一个 —— 顶行是它的头像和名字（项目的话右端常用命令），下面工具条和列表。
  // 单栏布局：顶上只有工具条（跨所有项目，「新建…」打开时再选项目），下面 Bot 一节、全部项目一节。
  const content = single
    ? (
      <>
        <div className="workspace-sidebar-top">{tools("新建…")}</div>
        <SingleSidebarList {...treeProps} currentProject={currentProject} selectedBotId={selectedBotId} onNewBot={onNewBot}
          onNewProject={onNewProject} onReorderProjects={onReorderProjects} onCreateIn={onCreateIn} commands={commands} />
      </>
    )
    : subject.kind === "bot" ? bot && (
      <BotSidebarPanel bot={bot} projects={projects} tasks={tasks} selectedTaskId={selectedTaskId} retroOpen={retroOpen} onRetro={onRetro} {...botSidebar} />
    ) : (
      <>
        <div className="workspace-sidebar-top">
          <div className="workspace-sidebar-selectors">
            <span className="workspace-sidebar-subject">
              {taskMode
                ? <span className="workspace-project-avatar workspace-project-avatar--task-mode" aria-hidden="true"><ListChecks size={13} weight="bold" /></span>
                : currentProject && <ProjectAvatar project={currentProject} />}
              <b>{taskMode ? TASK_MODE_LABEL : currentProject?.name ?? "选择项目"}</b>
            </span>
            <CommandsLauncher
              currentProject={currentProject}
              canUseTerminal={commands.canUseTerminal}
              openSignal={commands.openSignal}
              onOpenCommandLog={commands.onOpenCommandLog}
              onManageCommands={commands.onManageCommands}
              notify={notify}
            />
          </div>
          {tools("新建任务")}
        </div>
        <TaskTree {...treeProps} currentProjectId={currentProject?.id ?? null} />
      </>
    );

  return (
    <>
    {!single && rail()}
    <aside className={`workspace-sidebar${single ? " workspace-sidebar--single" : ""}${spread.laidOut ? " is-spread" : ""}${spread.open ? " is-spread-open" : ""}`} aria-label={single ? "Bot 与全部项目" : bot ? bot.name : taskMode ? TASK_MODE_LABEL : currentProject?.name ?? "项目"}>
      {content}
      {/* 分支胶囊跟着当前项目走（单栏里就是选中任务所在的项目）；单栏和任务模式里不止一个项目，胶囊上连名字一起写。 */}
      <SidebarBottom
        gitProject={bot ? null : currentProject}
        namedProject={single || taskMode}
        onOpenTerminal={onOpenTerminal}
        spreadOpen={spread.open}
        onChat={onChat}
        chatOpen={chatOpen}
        onAssistant={onAssistant}
        assistantOpen={assistantOpen}
        onSettings={single ? onSettings : undefined}
        onToggleCollapsed={onToggleCollapsed}
        notify={notify}
      />
      <WorkspaceResizeHandle width={width} onChange={onWidthChange} />
    </aside>
    </>
  );
}
