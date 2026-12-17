import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { HandoffTarget, ProjectView, TaskListItem } from "@navi/shared";
import type { BotView } from "@navi/shared/bot";
import { CaretRight, GearSix, Play, Plus } from "@phosphor-icons/react";
import { BotAvatar } from "../bot/BotAvatar.tsx";
import { BOT_UNREAD_LABEL } from "../bot/botUnread.ts";
import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import type { TerminalSessionInfo } from "../lib/api.ts";
import type { ActionToken } from "../lib/latestInteraction.ts";
import { CommandsLauncher } from "./CommandsLauncher.tsx";
import { SETTINGS_SHORTCUT_LABEL } from "./goChord.ts";
import type { OutboundBar } from "./OutboundStatusBar.tsx";
import { ProjectAvatar } from "./ProjectAvatar.tsx";
import { busyBots } from "./railModel.ts";
import { TaskTree, type ProjectHead } from "./TaskTree.tsx";
import type { TaskScope } from "./taskScope.ts";
import { useProjectReorder } from "./useProjectReorder.ts";
import type { SidebarSpread } from "./useSidebarSpread.ts";
import { RailButton } from "./WorkspaceRail.tsx";

// 单栏布局（docs/bots.md §7，样机 docs/demos/bot-sidebar/v2）：上面一节 Bot、下面一节全部项目，没有窄栏。
// 跟窄栏布局共用同一套数据和行组件（TaskTree 的「全部项目」那一档），不同的只是「在看谁」由谁回答：
// 窄栏布局是最左那条，这里是 Bot 头像和任务行自己的选中态。

export type SidebarCommands = {
  canUseTerminal: boolean;
  /** 递增序号，变一次 = 快捷键 G C 按了一下。 */
  openSignal: number;
  /** 会话和「管理」都带着它是哪个项目的（单栏里弹层可以不是当前项目的，见 useCommandsWiring）。 */
  onOpenCommandLog: (session: TerminalSessionInfo, intent: ActionToken) => void;
  onManageCommands: (projectId: string) => void;
};

const FOLDS_STORAGE_KEY = "navi:sidebar-single:folded";
type Section = "bots" | "projects";

function readFolds(): Set<Section> {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(FOLDS_STORAGE_KEY) ?? "[]");
    return new Set(Array.isArray(raw) ? raw.filter((key): key is Section => key === "bots" || key === "projects") : []);
  } catch {
    return new Set();
  }
}

// 两节各自收没收，记在本机（每个项目自己收没收跟任务树的分节记在一起，见 TaskTreeRows 的 useCollapsedSections）。
function useSectionFolds() {
  const [folded, setFolded] = useState(readFolds);
  useEffect(() => {
    try {
      window.localStorage.setItem(FOLDS_STORAGE_KEY, JSON.stringify([...folded]));
    } catch {
      // 存不下就只在这一次里记得。
    }
  }, [folded]);
  const unfold = useCallback((section: Section) => setFolded((current) => {
    if (!current.has(section)) return current;
    const next = new Set(current);
    next.delete(section);
    return next;
  }), []);
  const toggle = (section: Section) => setFolded((current) => {
    const next = new Set(current);
    if (next.has(section)) next.delete(section);
    else next.add(section);
    return next;
  });
  return { folded, toggle, unfold };
}

// 一节的头：名字 + 折叠箭头，右端那颗 + 指到这一行才出。收起时里面有 Bot 在干活，名字后面留一颗会动的点；
// 有 Bot 说完了还没看，留一颗实心点（头像上那颗收起来就看不见了）。
function SectionHead({ label, open, busy = false, unread = false, addLabel, onToggle, onAdd }: {
  label: string;
  open: boolean;
  busy?: boolean;
  unread?: boolean;
  addLabel: string;
  onToggle: () => void;
  onAdd: () => void;
}) {
  const tip = useHoverTip();
  return (
    <div className="workspace-single-section">
      <button type="button" className="workspace-single-section-toggle" aria-expanded={open} onClick={onToggle}>
        <span>{label}</span>
        {!open && busy && <i className="workspace-single-busy" role="img" aria-label="有 Bot 在干活" />}
        {!open && unread && <i className="workspace-single-unread" role="img" aria-label={`有 Bot ${BOT_UNREAD_LABEL}`} />}
        <CaretRight size={10} weight="bold" aria-hidden="true" />
      </button>
      <button type="button" className="workspace-single-add" aria-label={addLabel} {...tip.anchorProps} onClick={() => { tip.hide(); onAdd(); }}>
        <Plus size={13} aria-hidden="true" />
      </button>
      <HoverTip at={tip.at}>{addLabel}</HoverTip>
    </div>
  );
}

function BotCell({ bot, on, busy, unread, onClick }: { bot: BotView; on: boolean; busy: boolean; unread: boolean; onClick: () => void }) {
  const tip = useHoverTip();
  return (
    <>
      <button
        type="button"
        className={`workspace-single-bot${on ? " is-on" : ""}`}
        aria-label={unread ? `${bot.name}，${BOT_UNREAD_LABEL}` : bot.name}
        aria-current={on || undefined}
        {...tip.anchorProps}
        onClick={() => { tip.hide(); onClick(); }}
      >
        <BotAvatar bot={bot} size="rail" busy={busy} unread={unread} />
      </button>
      <HoverTip at={tip.at}>{bot.name}</HoverTip>
    </>
  );
}

// 常用命令 ▶ 挂在项目那一行上。真正的启动器（会按项目轮询会话）同一时刻只挂一个：默认是当前项目的
// （它在跑时那颗 ▶ 常亮，G C 开合的也是它）；点了别的项目那颗才把那个项目的挂上来、当场打开。
// 「一挂上就开着」只给挂上的那一下：挂好之后就摘掉，免得之后收起再展开「项目」那一节、重新挂上时又自己弹出来。
// 「项目」整节收着时项目行都不在，G C 就把那一节展开、挂上当前项目的并开着 —— 按下去不能没反应。
function useRowLauncher(currentProjectId: string | null, openSignal: number, projectsFolded: boolean, unfoldProjects: () => void) {
  const [picked, setPicked] = useState<string | null>(null);
  const [openFor, setOpenFor] = useState<string | null>(null);
  useEffect(() => { if (openFor) setOpenFor(null); }, [openFor]);
  useEffect(() => { setPicked(null); }, [currentProjectId]);
  const seen = useRef(openSignal);
  useEffect(() => {
    if (openSignal === seen.current) return;
    seen.current = openSignal;
    // G C 说的是当前项目：挂着的是别的项目时换回来，并且一挂上就开着。
    if (projectsFolded) unfoldProjects();
    if (projectsFolded || (picked && picked !== currentProjectId)) { setPicked(null); setOpenFor(currentProjectId); }
  }, [currentProjectId, openSignal, picked, projectsFolded, unfoldProjects]);
  return {
    mountedFor: picked ?? currentProjectId,
    openFor,
    pick: (projectId: string) => { setPicked(projectId); setOpenFor(projectId); },
  };
}

function ProjectGroupHead({ project, collapsed, onToggle, reorder, dragging, swallowClick, actions }: {
  project: ProjectView;
  collapsed: boolean;
  onToggle: () => void;
  reorder: ReturnType<ReturnType<typeof useProjectReorder>["rowProps"]>;
  dragging: boolean;
  swallowClick: (event: { detail: number }) => boolean;
  actions: ReactNode;
}) {
  return (
    <div className={`workspace-single-project${dragging ? " is-dragging" : ""}`} {...reorder}>
      <button
        type="button"
        className="workspace-single-project-toggle"
        aria-expanded={!collapsed}
        onClick={(event) => { if (!swallowClick(event)) onToggle(); }}
      >
        <ProjectAvatar project={project} />
        <b>{project.name}</b>
        <CaretRight size={10} weight="bold" aria-hidden="true" />
      </button>
      <span className="workspace-single-project-actions">{actions}</span>
    </div>
  );
}

function RowIconButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  const tip = useHoverTip();
  return (
    <>
      <button type="button" className="workspace-single-row-action" aria-label={label} {...tip.anchorProps} onClick={() => { tip.hide(); onClick(); }}>
        {children}
      </button>
      <HoverTip at={tip.at}>{label}</HoverTip>
    </>
  );
}

export function SingleSidebarList({
  projects, bots, unreadBots, tasks, scope, currentProject, selectedBotId, selectedTaskId, selectedRemoteTaskId, spread,
  onTask, onRemoteTask, onHandoffFinished, onQueueChanged, outbound, notify,
  onBot, onNewBot, onNewProject, onReorderProjects, onCreateIn, commands,
}: {
  projects: ProjectView[];
  bots: BotView[];
  unreadBots: Set<string>;
  tasks: TaskListItem[];
  scope: TaskScope;
  currentProject: ProjectView | null;
  selectedBotId: string | null;
  selectedTaskId: string | null;
  selectedRemoteTaskId: string | null;
  spread: SidebarSpread;
  onTask: (task: TaskListItem) => void;
  onRemoteTask: (task: TaskListItem, target: HandoffTarget) => void;
  onHandoffFinished: () => Promise<void> | void;
  onQueueChanged: () => void;
  outbound: OutboundBar;
  notify: (message: string) => void;
  onBot: (botId: string) => void;
  onNewBot: () => void;
  onNewProject: () => void;
  onReorderProjects: (projectIds: string[]) => void;
  onCreateIn: (projectId: string) => void;
  commands: SidebarCommands;
}) {
  const { folded, toggle, unfold } = useSectionFolds();
  const unfoldProjects = useCallback(() => unfold("projects"), [unfold]);
  const busy = useMemo(() => busyBots(bots, tasks), [bots, tasks]);
  // 项目组头按住上下拖调先后，跟窄栏上拖项目方块写的是同一份个人顺序。
  const scroller = useRef<HTMLElement | null>(null);
  const projectIds = useMemo(() => projects.map((project) => project.id), [projects]);
  const reorder = useProjectReorder({ ids: projectIds, enabled: projects.length > 1 && !folded.has("projects"), listRef: scroller, scrollRef: scroller, onCommit: onReorderProjects });
  const ordered = useMemo(() => {
    const byId = new Map(projects.map((project) => [project.id, project]));
    return reorder.order.flatMap((id) => byId.get(id) ?? []);
  }, [projects, reorder.order]);
  const currentProjectId = currentProject?.id ?? null;
  const launcher = useRowLauncher(currentProjectId, commands.openSignal, folded.has("projects"), unfoldProjects);

  const projectHead: ProjectHead = ({ project, collapsed, onToggle }) => (
    <ProjectGroupHead
      project={project}
      collapsed={collapsed}
      onToggle={onToggle}
      reorder={reorder.rowProps(project.id)}
      dragging={reorder.dragging === project.id}
      swallowClick={reorder.shouldSwallowClick}
      actions={<>
        {commands.canUseTerminal && (launcher.mountedFor === project.id
          ? (
            <CommandsLauncher
              key={project.id}
              currentProject={project}
              canUseTerminal
              floating
              openOnMount={launcher.openFor === project.id}
              openSignal={project.id === currentProjectId ? commands.openSignal : undefined}
              onOpenCommandLog={commands.onOpenCommandLog}
              onManageCommands={commands.onManageCommands}
              notify={notify}
            />
          )
          : <RowIconButton label="常用命令" onClick={() => launcher.pick(project.id)}><Play size={12} weight="fill" aria-hidden="true" /></RowIconButton>)}
        <RowIconButton label={`在 ${project.name} 新建任务`} onClick={() => onCreateIn(project.id)}><Plus size={13} aria-hidden="true" /></RowIconButton>
      </>}
    />
  );

  const head = (
    <>
      <SectionHead label="Bot" open={!folded.has("bots")} busy={bots.some((bot) => busy.has(bot.id))} unread={unreadBots.size > 0} addLabel="新建 Bot" onToggle={() => toggle("bots")} onAdd={onNewBot} />
      {!folded.has("bots") && bots.length > 0 && (
        <div className="workspace-single-bots">
          {bots.map((bot) => <BotCell key={bot.id} bot={bot} on={bot.id === selectedBotId} busy={busy.has(bot.id)} unread={unreadBots.has(bot.id)} onClick={() => onBot(bot.id)} />)}
        </div>
      )}
      <SectionHead label="项目" open={!folded.has("projects")} addLabel="新建项目" onToggle={() => toggle("projects")} onAdd={onNewProject} />
    </>
  );

  return (
    <div className={`workspace-single-list${reorder.dragging ? " is-reordering" : ""}`}>
      <TaskTree
        projects={ordered}
        currentProjectId={currentProjectId}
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
        head={head}
        folded={folded.has("projects")}
        scrollRef={scroller}
        projectHead={projectHead}
      />
    </div>
  );
}

// 单栏收起：没有窄栏可留，只剩一条同宽的竖条放原来最底下那几样（展开、常用命令、助手）和设置。
export function SingleSidebarStub({ footer, onSettings }: { footer: ReactNode; onSettings: () => void }) {
  return (
    <nav className="workspace-rail workspace-rail--stub is-alone" aria-label="侧边栏">
      <div className="workspace-rail-scroll" />
      <div className="workspace-rail-foot">
        {footer}
        <RailButton label="设置" keys={SETTINGS_SHORTCUT_LABEL} variant="foot" onClick={onSettings}><GearSix size={17} aria-hidden="true" /></RailButton>
      </div>
    </nav>
  );
}
