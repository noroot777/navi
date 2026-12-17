import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ProjectView, TaskListItem } from "@navi/shared";
import type { BotView } from "@navi/shared/bot";
import { CaretUp, GearSix, ListChecks, Plus } from "@phosphor-icons/react";
import { BotAvatar } from "../bot/BotAvatar.tsx";
import { BOT_UNREAD_LABEL } from "../bot/botUnread.ts";
import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import { SETTINGS_SHORTCUT_LABEL } from "./goChord.ts";
import { ProjectAvatar } from "./ProjectAvatar.tsx";
import { busyBots, mergeLooseOrder, QUIET_AFTER_DAYS, quietProjects, type RailSubject } from "./railModel.ts";
import { TASK_MODE_LABEL, TASK_MODE_SHORTCUT_LABEL } from "./taskScope.ts";
import { useProjectReorder } from "./useProjectReorder.ts";

type RowProps = ReturnType<ReturnType<typeof useProjectReorder>["rowProps"]>;

const FOLDER_KEY = "navi:rail-folder-open";

// 窄栏上的一格：只有图标，名字指上去才出（往右弹，左边就是窗口边）。选中的那一格左缘一道竖条 + 一块浅色托盘。
// 不挂待处理数的角标：十几个项目各顶一颗红数字，整条栏全是红点，数字又多半是攒着没验收的，读不出急不急；
// 要处理的事去任务模式里看。
export function RailButton({ label, status, keys, on = false, variant, reorder, onClick, children }: {
  label: string;
  /** 只念给读屏听的状态（头像上那颗点的意思）；悬停提示仍只写名字。 */
  status?: string;
  keys?: string;
  on?: boolean;
  variant?: "add" | "foot";
  reorder?: RowProps;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  children: ReactNode;
}) {
  const tip = useHoverTip({ placement: "right" });
  return (
    <>
      <button
        className={`workspace-rail-item${variant ? ` workspace-rail-item--${variant}` : ""}${on ? " is-on" : ""}`}
        type="button"
        aria-label={status ? `${label}，${status}` : label}
        aria-current={on || undefined}
        {...reorder}
        {...tip.anchorProps}
        onPointerDown={(event) => { tip.hide(); reorder?.onPointerDown(event); }}
        onClick={(event) => { tip.hide(); onClick(event); }}
      >
        {children}
      </button>
      <HoverTip at={tip.at}>{label}{keys && <> <kbd>{keys}</kbd></>}</HoverTip>
    </>
  );
}

export function WorkspaceRail({
  projects,
  bots,
  unreadBots,
  tasks,
  subject,
  footer,
  alone = false,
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
  unreadBots: Set<string>;
  tasks: TaskListItem[];
  subject: RailSubject;
  /** 侧栏收起时原来那一列里的几样（展开、常用命令…）沉到窄栏底下，设置之上。 */
  footer?: ReactNode;
  /** 侧栏收起、只剩这一条：要撑到红绿灯同宽（window-shell.css）。 */
  alone?: boolean;
  onTaskMode: () => void;
  onBot: (botId: string) => void;
  onNewBot: () => void;
  onProject: (projectId: string) => void;
  onNewProject: () => void;
  onReorderProjects: (projectIds: string[]) => void;
  onSettings: () => void;
}) {
  const busy = useMemo(() => busyBots(bots, tasks), [bots, tasks]);
  // 好些天没动静的项目叠进最底下的文件夹（railModel.ts），外面只摆常用的。文件夹开着还是合着记在本机。
  const quiet = useMemo(() => quietProjects(projects, tasks, Date.now()), [projects, tasks]);
  const [folderOpen, setFolderOpen] = useState(() => window.localStorage.getItem(FOLDER_KEY) === "1");
  useEffect(() => { window.localStorage.setItem(FOLDER_KEY, folderOpen ? "1" : "0"); }, [folderOpen]);
  // 外面那一串按住上下拖调先后（同原来的项目下拉，写的是同一份个人顺序）。
  const list = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const projectIds = useMemo(() => projects.map((project) => project.id), [projects]);
  const looseIds = useMemo(() => projectIds.filter((id) => !quiet.has(id)), [projectIds, quiet]);
  const reorder = useProjectReorder({
    ids: looseIds,
    enabled: looseIds.length > 1,
    listRef: list,
    scrollRef: scroller,
    onCommit: (ids) => onReorderProjects(mergeLooseOrder(projectIds, ids)),
  });
  const byId = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects]);
  const ordered = reorder.order.flatMap((id) => byId.get(id) ?? []);
  const folded = projects.filter((project) => quiet.has(project.id));
  const isOn = (project: ProjectView) => subject.kind === "project" && subject.projectId === project.id;
  const projectButton = (project: ProjectView, reorderProps?: RowProps) => (
    <RailButton
      key={project.id}
      label={project.name}
      on={isOn(project)}
      reorder={reorderProps}
      onClick={(event) => { if (!reorder.shouldSwallowClick(event)) onProject(project.id); }}
    >
      <ProjectAvatar project={project} size="rail" />
    </RailButton>
  );

  return (
    <nav className={`workspace-rail${alone ? " is-alone" : ""}`} aria-label="任务模式、Bot 与项目">
      <div className="workspace-rail-scroll" ref={scroller}>
        <RailButton label={TASK_MODE_LABEL} keys={TASK_MODE_SHORTCUT_LABEL} on={subject.kind === "tasks"} onClick={onTaskMode}>
          <span className="workspace-rail-mode"><ListChecks size={18} weight="bold" aria-hidden="true" /></span>
        </RailButton>
        <i className="workspace-rail-sep" />
        {bots.map((bot) => (
          <RailButton key={bot.id} label={bot.name} status={unreadBots.has(bot.id) ? BOT_UNREAD_LABEL : undefined} on={subject.kind === "bot" && subject.botId === bot.id} onClick={() => onBot(bot.id)}>
            <BotAvatar bot={bot} size="rail" busy={busy.has(bot.id)} unread={unreadBots.has(bot.id)} />
          </RailButton>
        ))}
        <RailButton label="新建 Bot" variant="add" onClick={onNewBot}><Plus size={14} aria-hidden="true" /></RailButton>
        <i className="workspace-rail-sep" />
        <div className={`workspace-rail-projects${reorder.dragging ? " is-reordering" : ""}`} ref={list}>
          {ordered.map((project) => projectButton(project, reorder.rowProps(project.id)))}
        </div>
        {folded.length > 0 && (folderOpen ? (
          <div className="workspace-rail-folder-open">
            <RailButton label="收起" onClick={() => setFolderOpen(false)}>
              <span className="workspace-rail-folder-close"><CaretUp size={14} weight="bold" aria-hidden="true" /></span>
            </RailButton>
            {folded.map((project) => projectButton(project))}
          </div>
        ) : (
          <RailButton label={`${QUIET_AFTER_DAYS} 天没动静的项目 · ${folded.length}`} on={folded.some(isOn)} onClick={() => setFolderOpen(true)}>
            <span className="workspace-rail-folder">
              {folded.slice(0, 4).map((project) => <ProjectAvatar key={project.id} project={project} size="mini" />)}
            </span>
          </RailButton>
        ))}
        <RailButton label="新建项目" variant="add" onClick={onNewProject}><Plus size={14} aria-hidden="true" /></RailButton>
      </div>
      <div className="workspace-rail-foot">
        {footer}
        <RailButton label="设置" keys={SETTINGS_SHORTCUT_LABEL} variant="foot" onClick={onSettings}><GearSix size={17} aria-hidden="true" /></RailButton>
      </div>
    </nav>
  );
}
