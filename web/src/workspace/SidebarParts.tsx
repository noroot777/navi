import type { ProjectView, TaskListItem } from "@navi/shared";
import { CalendarDots, ChatCircleDots, ClockCounterClockwise, GearSix, ListBullets, MagnifyingGlass, NotePencil, Plus, SidebarSimple } from "@phosphor-icons/react";
import { AssistantIcon } from "../assistant/AssistantIcon.tsx";
import { ColorThemeMenu } from "../components/ColorThemeChoice.tsx";
import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import { useNarrowScreen } from "../lib/useNarrowScreen.ts";
import { RETRO_SHORTCUT_LABEL, SETTINGS_SHORTCUT_LABEL } from "./goChord.ts";
import { ProjectGitContext } from "./ProjectGitContext.tsx";
import { SidebarIconButton } from "./SidebarIconButton.tsx";
import { FilterMenuButton, FilterScopeLine, SpreadFilterControls } from "./SpreadFilterControls.tsx";
import type { TaskScope } from "./taskScope.ts";
import type { SidebarSpread } from "./useSidebarSpread.ts";
import { NEW_NOTE_SHORTCUT, workspaceModifierLabel } from "./useWorkspaceShortcuts.ts";

// 侧栏里两种布局（窄栏 / 单栏，docs/bots.md §7）共用的两行：顶上的工具条、最底下那一行。

// 工具条：左边按 F、R、⌘K、随手记、工作回顾排五颗图标，右端是新建。铺开时状态筛选的胶囊夹在中间，
// 不另起一行。手机上铺开没有意义，最左那一格换成筛选菜单 —— 两种筛选入口在这里二选一，保证支持筛选的
// 作用域在哪种屏幕上都摸得到一个入口。
export function SidebarTools({ spread, tasks, scope, newLabel, onOpenRecall, onSearch, onNotes, onRetro, retroOpen, onCreate }: {
  spread: SidebarSpread;
  tasks: TaskListItem[];
  scope: TaskScope;
  newLabel: string;
  onOpenRecall: () => void;
  onSearch: () => void;
  onNotes: () => void;
  onRetro: () => void;
  retroOpen: boolean;
  onCreate: () => void;
}) {
  const modifier = workspaceModifierLabel();
  const narrowScreen = useNarrowScreen();
  return (
    <>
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
        <NewTaskButton label={newLabel} onCreate={onCreate} />
      </div>
      <FilterScopeLine spread={spread} tasks={tasks} scope={scope} />
    </>
  );
}

// 「新建」收在工具行右端、带字：它是侧栏里最常按的一下，是这一行唯一写了字的入口，
// 不跟左边那几颗图标长得一样。
function NewTaskButton({ label, onCreate }: { label: string; onCreate: () => void }) {
  const tip = useHoverTip();
  return (
    <>
      <button className="workspace-new-task" type="button" {...tip.anchorProps} onClick={() => { tip.hide(); onCreate(); }}>
        <Plus size={14} aria-hidden="true" />
        <span>{label}</span>
      </button>
      <HoverTip at={tip.at}>新建任务 <kbd>C</kbd></HoverTip>
    </>
  );
}

// 最底下一行：左边主仓的分支（点开「项目 Git」从这一行上沿弹出来），右边几颗图标——聊天、助手（去别处），
// 配色（画着现在那一档），设置（单栏没有窄栏，设置落在这里），收起。名字都在提示里。
export function SidebarBottom({ gitProject, namedProject, onOpenTerminal, spreadOpen, onChat, chatOpen, onAssistant, assistantOpen, onSettings, onToggleCollapsed, notify }: {
  /** 分支胶囊说的是哪个项目；null = 这一栏不在说项目（窄栏选中的是 Bot）。 */
  gitProject: ProjectView | null;
  /** 胶囊上要不要连项目名一起写：这一栏不止一个项目时得说清是谁的分支。 */
  namedProject: boolean;
  onOpenTerminal: (() => void) | null;
  spreadOpen: boolean;
  onChat?: () => void;
  chatOpen?: boolean;
  onAssistant?: () => void;
  assistantOpen?: boolean;
  onSettings?: () => void;
  onToggleCollapsed: () => void;
  notify: (message: string) => void;
}) {
  return (
    <div className="workspace-sidebar-bottom">
      {gitProject
        ? (
          <ProjectGitContext
            projectId={gitProject.id}
            health={gitProject.health}
            project={namedProject ? gitProject : null}
            canManage={gitProject.myRole === "admin"}
            onOpenTerminal={onOpenTerminal}
          />
        )
        : <span className="workspace-sidebar-bottom-gap" />}
      {spreadOpen && (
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
      {onSettings && (
        <SidebarIconButton label="设置" keys={SETTINGS_SHORTCUT_LABEL} placement="above" onClick={onSettings}>
          <GearSix size={15} aria-hidden="true" />
        </SidebarIconButton>
      )}
      <SidebarIconButton className="workspace-sidebar-collapse" label="收起侧边栏" placement="above" onClick={onToggleCollapsed}>
        <SidebarSimple size={15} aria-hidden="true" />
      </SidebarIconButton>
    </div>
  );
}
