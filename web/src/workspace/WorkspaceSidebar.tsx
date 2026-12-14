import { AssistantIcon } from "../assistant/AssistantIcon.tsx";
import type { HandoffTarget, ProjectView, TaskListItem } from "@navi/shared";
import type { BotView } from "@navi/shared/bot";
import type { TerminalSessionInfo } from "../lib/api.ts";
import type { OutboundBar } from "./OutboundStatusBar.tsx";
import {
  CalendarDots,
  ListBullets,
  ListChecks,
  MagnifyingGlass,
  NotePencil,
  Plus,
  SidebarSimple,
  ChatCircleDots,
  ClockCounterClockwise,
} from "@phosphor-icons/react";
import { ColorThemeMenu } from "../components/ColorThemeChoice.tsx";
import { CommandsLauncher } from "./CommandsLauncher.tsx";
import { ProjectAvatar } from "./ProjectAvatar.tsx";
import { ProjectGitContext } from "./ProjectGitContext.tsx";
import { RETRO_SHORTCUT_LABEL } from "./goChord.ts";
import { SidebarIconButton } from "./SidebarIconButton.tsx";
import { FilterMenuButton, FilterScopeLine, SpreadFilterControls } from "./SpreadFilterControls.tsx";
import { TaskTree } from "./TaskTree.tsx";
import { BotSidebarPanel } from "../bot/BotPlaceholder.tsx";
import type { RailSubject } from "./railModel.ts";
import { WorkspaceRail } from "./WorkspaceRail.tsx";
import { TASK_MODE_LABEL, type TaskScope } from "./taskScope.ts";
import { type SidebarSpread } from "./useSidebarSpread.ts";
import { NEW_NOTE_SHORTCUT, workspaceModifierLabel } from "./useWorkspaceShortcuts.ts";
import { WorkspaceResizeHandle } from "./WorkspaceResizeHandle.tsx";
import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import { useNarrowScreen } from "../lib/useNarrowScreen.ts";


export function WorkspaceSidebar({
  projects,
  bots,
  subject,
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
  onNewProject,
  onReorderProjects,
  onSettings,
}: {
  projects: ProjectView[];
  bots: BotView[];
  /** 最左窄栏选中的那一个；右边这一栏只属于它。 */
  subject: RailSubject;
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
  /** 顶行那颗 ▶(常用命令)要的一整套接线;没权限用终端时由 CommandsLauncher 自己收掉。 */
  commands: {
    canUseTerminal: boolean;
    /** 递增序号,变一次 = 快捷键 G C 按了一下。 */
    openSignal: number;
    onOpenCommandLog: (session: TerminalSessionInfo) => void;
    onManageCommands: () => void;
  };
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
  onNewProject: () => void;
  onReorderProjects: (projectIds: string[]) => void;
  onSettings: () => void;
}) {
  const modifier = workspaceModifierLabel();
  const narrowScreen = useNarrowScreen();
  const taskMode = scope.kind === "tasks";
  const bot = subject.kind === "bot" ? bots.find((item) => item.id === subject.botId) ?? null : null;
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
  // 收起 = 只剩窄栏。原来收起那一列上的几样沉到窄栏底下：展开键、常用命令（不然侧栏一收，▶ 和快捷键
  // G C 就一起没了去处）、助手。
  if (collapsed) {
    return rail(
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
      </>,
    );
  }

  return (
    <>
    {rail()}
    <aside className={`workspace-sidebar${spread.laidOut ? " is-spread" : ""}${spread.open ? " is-spread-open" : ""}`} aria-label={bot ? bot.name : taskMode ? TASK_MODE_LABEL : currentProject?.name ?? "项目"}>
      {subject.kind === "bot" ? <BotSidebarPanel bot={bot} /> : <>
      {/* 顶上两行：这一栏是谁的（名字、常用命令），再是一行工具（列表、我说过的话、搜索、随手记、新建）。
          换项目 / 进任务模式在左边窄栏上，这里不再有切换下拉。主仓在哪个分支挪到了最底下那一行。 */}
      <div className="workspace-sidebar-top">
        <div className="workspace-sidebar-selectors">
          <span className="workspace-sidebar-subject">
            {taskMode
              ? <span className="workspace-project-avatar workspace-project-avatar--task-mode" aria-hidden="true"><ListChecks size={13} weight="bold" /></span>
              : currentProject && <ProjectAvatar project={currentProject} />}
            <b>{taskMode ? TASK_MODE_LABEL : currentProject?.name ?? "选择项目"}</b>
          </span>
          {/* 顶行最右:常用命令的启动入口。 */}
          <CommandsLauncher
            currentProject={currentProject}
            canUseTerminal={commands.canUseTerminal}
            openSignal={commands.openSignal}
            onOpenCommandLog={commands.onOpenCommandLog}
            onManageCommands={commands.onManageCommands}
            notify={notify}
          />
        </div>
        {/* 第二行工具条：左边按 F、R、⌘K、随手记、工作回顾排五颗图标，右端是「新建任务」。铺开时
            状态筛选的胶囊夹在中间，不另起一行。手机上铺开没有意义，最左那一格换成筛选菜单 ——
            两种筛选入口在这里二选一，保证支持筛选的项目在哪种屏幕上都摸得到一个入口。 */}
        <div className="workspace-sidebar-tools" role="toolbar" aria-label="任务工具">
          {narrowScreen
            ? <FilterMenuButton spread={spread} tasks={tasks} scope={scope} />
            : (
              <SidebarIconButton label={spread.open ? "收起任务列表" : "打开任务列表"} keys="F" pressed={spread.open} onClick={spread.toggle}>
                <ListBullets size={16} aria-hidden="true" />
              </SidebarIconButton>
            )}
          <SidebarIconButton label="我说过的话" keys="R" haspopup="dialog" onClick={onOpenRecall}>
            <ClockCounterClockwise size={16} aria-hidden="true" />
          </SidebarIconButton>
          <SidebarIconButton label="搜索" keys={`${modifier} K`} haspopup="dialog" onClick={onSearch}>
            <MagnifyingGlass size={15} aria-hidden="true" />
          </SidebarIconButton>
          <SidebarIconButton label="随手记" keys={NEW_NOTE_SHORTCUT.toUpperCase()} onClick={onNotes}>
            <NotePencil size={15} aria-hidden="true" />
          </SidebarIconButton>
          <SidebarIconButton label="工作回顾" keys={RETRO_SHORTCUT_LABEL} pressed={retroOpen} onClick={onRetro}>
            <CalendarDots size={15} weight={retroOpen ? "fill" : "regular"} aria-hidden="true" />
          </SidebarIconButton>
          <SpreadFilterControls spread={spread} tasks={tasks} scope={scope} />
          <NewTaskButton onCreate={onCreate} />
        </div>
        <FilterScopeLine spread={spread} tasks={tasks} scope={scope} />
      </div>

      <TaskTree
        projects={projects}
        currentProjectId={currentProject?.id ?? null}
        scope={scope}
        tasks={tasks}
        selectedTaskId={selectedTaskId}
        selectedRemoteTaskId={selectedRemoteTaskId}
        spread={spread}
        onTask={onTask}
        onRemoteTask={onRemoteTask}
        onHandoffFinished={onHandoffFinished}
        onQueueChanged={onQueueChanged}
        outbound={outbound}
        notify={notify}
        bots={bots}
        onBot={onBot}
      />
      </>}

      {/* 最底下一行：左边主仓的分支（点开「项目 Git」从这一行上沿弹出来），右边四颗图标——
          聊天、助手（去别处），配色（画着现在那一档），收起。名字都在提示里。连接好不好不在
          这儿点灯了，看状态栏右端。 */}
      <div className="workspace-sidebar-bottom">
        {currentProject && !bot
          ? (
            <ProjectGitContext
              projectId={currentProject.id}
              health={currentProject.health}
              project={taskMode ? currentProject : null}
              canManage={currentProject.myRole === "admin"}
              onOpenTerminal={onOpenTerminal}
            />
          )
          : <span className="workspace-sidebar-bottom-gap" />}
        {spread.open && (
          <span className="workspace-spread-hint">
            <kbd>J</kbd><kbd>K</kbd> 选 · <kbd>Enter</kbd> 打开 · 指住右边两列看全文 · <kbd>F</kbd>/<kbd>Esc</kbd> 收起
          </span>
        )}
        {onChat && (
          <SidebarIconButton label="聊天" placement="above" pressed={!!chatOpen} onClick={onChat}>
            <ChatCircleDots size={15} weight={chatOpen ? "fill" : "regular"} aria-hidden="true" />
          </SidebarIconButton>
        )}
        {onAssistant && (
          <SidebarIconButton className="workspace-assistant-entry" label="Navi 助手" placement="above" pressed={!!assistantOpen} onClick={onAssistant}>
            <AssistantIcon size={15} filled={assistantOpen} />
          </SidebarIconButton>
        )}
        <ColorThemeMenu notify={notify} buttonClassName="workspace-side-icon" />
        <SidebarIconButton className="workspace-sidebar-collapse" label="收起侧边栏" placement="above" onClick={onToggleCollapsed}>
          <SidebarSimple size={15} aria-hidden="true" />
        </SidebarIconButton>
      </div>
      <WorkspaceResizeHandle width={width} onChange={onWidthChange} />
    </aside>
    </>
  );
}

// 「新建任务」收在工具行右端、带字：它是侧栏里最常按的一下，是这一行唯一写了字的入口，
// 不跟左边那几颗图标长得一样。
function NewTaskButton({ onCreate }: { onCreate: () => void }) {
  const tip = useHoverTip();
  return (
    <>
      <button className="workspace-new-task" type="button" {...tip.anchorProps} onClick={() => { tip.hide(); onCreate(); }}>
        <Plus size={14} aria-hidden="true" />
        <span>新建任务</span>
      </button>
      <HoverTip at={tip.at}>新建任务 <kbd>C</kbd></HoverTip>
    </>
  );
}
