import { useMemo, useRef, type ReactNode } from "react";
import type { ProjectView, TaskListItem } from "@navi/shared";
import type { BotView } from "@navi/shared/bot";
import { GearSix, ListChecks, Plus } from "@phosphor-icons/react";
import { BotAvatar } from "../bot/BotAvatar.tsx";
import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import { SETTINGS_SHORTCUT_LABEL } from "./goChord.ts";
import { ProjectAvatar } from "./ProjectAvatar.tsx";
import { attentionByProject, badgeText, busyBots, type RailSubject } from "./railModel.ts";
import { TASK_MODE_LABEL, TASK_MODE_SHORTCUT_LABEL } from "./taskScope.ts";
import { useProjectReorder } from "./useProjectReorder.ts";

type RowProps = ReturnType<ReturnType<typeof useProjectReorder>["rowProps"]>;

// 窄栏上的一格：只有图标，名字指上去才出（往右弹，左边就是窗口边）。选中的那一格左缘一道竖条 + 一块浅色托盘。
export function RailButton({ label, keys, on = false, badge = 0, variant, reorder, onClick, children }: {
  label: string;
  keys?: string;
  on?: boolean;
  badge?: number;
  variant?: "add" | "foot";
  reorder?: RowProps;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  children: ReactNode;
}) {
  const tip = useHoverTip({ placement: "right" });
  const name = badge ? `${label}，${badge} 项待处理` : label;
  return (
    <>
      <button
        className={`workspace-rail-item${variant ? ` workspace-rail-item--${variant}` : ""}${on ? " is-on" : ""}`}
        type="button"
        aria-label={name}
        aria-current={on || undefined}
        {...reorder}
        {...tip.anchorProps}
        onPointerDown={(event) => { tip.hide(); reorder?.onPointerDown(event); }}
        onClick={(event) => { tip.hide(); onClick(event); }}
      >
        {children}
        {badge > 0 && <span className="workspace-rail-badge" aria-hidden="true">{badgeText(badge)}</span>}
      </button>
      <HoverTip at={tip.at}>{label}{keys && <> <kbd>{keys}</kbd></>}</HoverTip>
    </>
  );
}

export function WorkspaceRail({
  projects,
  bots,
  tasks,
  subject,
  footer,
  onTaskMode,
  onBot,
  onNewBot,
  onProject,
  onNewProject,
  onReorderProjects,
  onSettings,
}: {
  projects: ProjectView[];
  bots: BotView[];
  tasks: TaskListItem[];
  subject: RailSubject;
  /** 侧栏收起时原来那一列里的几样（展开、常用命令…）沉到窄栏底下，设置之上。 */
  footer?: ReactNode;
  onTaskMode: () => void;
  onBot: (botId: string) => void;
  onNewBot: () => void;
  onProject: (projectId: string) => void;
  onNewProject: () => void;
  onReorderProjects: (projectIds: string[]) => void;
  onSettings: () => void;
}) {
  const attention = useMemo(() => attentionByProject(tasks), [tasks]);
  const total = useMemo(() => projects.reduce((sum, project) => sum + (attention.get(project.id) ?? 0), 0), [attention, projects]);
  const busy = useMemo(() => busyBots(bots, tasks), [bots, tasks]);
  // 项目方块按住上下拖调先后（同原来的项目下拉，写的是同一份个人顺序）。
  const list = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const projectIds = useMemo(() => projects.map((project) => project.id), [projects]);
  const reorder = useProjectReorder({ ids: projectIds, enabled: projects.length > 1, listRef: list, scrollRef: scroller, onCommit: onReorderProjects });
  const ordered = useMemo(() => {
    const byId = new Map(projects.map((project) => [project.id, project]));
    return reorder.order.flatMap((id) => byId.get(id) ?? []);
  }, [projects, reorder.order]);

  return (
    <nav className="workspace-rail" aria-label="任务模式、Bot 与项目">
      <div className="workspace-rail-scroll" ref={scroller}>
        <RailButton label={TASK_MODE_LABEL} keys={TASK_MODE_SHORTCUT_LABEL} on={subject.kind === "tasks"} badge={total} onClick={onTaskMode}>
          <span className="workspace-rail-mode"><ListChecks size={18} weight="bold" aria-hidden="true" /></span>
        </RailButton>
        <i className="workspace-rail-sep" />
        {bots.map((bot) => (
          <RailButton key={bot.id} label={bot.name} on={subject.kind === "bot" && subject.botId === bot.id} onClick={() => onBot(bot.id)}>
            <BotAvatar bot={bot} size="rail" busy={busy.has(bot.id)} />
          </RailButton>
        ))}
        <RailButton label="新建 Bot" variant="add" onClick={onNewBot}><Plus size={14} aria-hidden="true" /></RailButton>
        <i className="workspace-rail-sep" />
        <div className={`workspace-rail-projects${reorder.dragging ? " is-reordering" : ""}`} ref={list}>
          {ordered.map((project) => (
            <RailButton
              key={project.id}
              label={project.name}
              on={subject.kind === "project" && subject.projectId === project.id}
              badge={attention.get(project.id) ?? 0}
              reorder={reorder.rowProps(project.id)}
              onClick={(event) => { if (!reorder.shouldSwallowClick(event)) onProject(project.id); }}
            >
              <ProjectAvatar project={project} size="rail" />
            </RailButton>
          ))}
        </div>
        <RailButton label="新建项目" variant="add" onClick={onNewProject}><Plus size={14} aria-hidden="true" /></RailButton>
      </div>
      <div className="workspace-rail-foot">
        {footer}
        <RailButton label="设置" keys={SETTINGS_SHORTCUT_LABEL} variant="foot" onClick={onSettings}><GearSix size={17} aria-hidden="true" /></RailButton>
      </div>
    </nav>
  );
}
