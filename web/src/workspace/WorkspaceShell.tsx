import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { CaretLeft } from "@phosphor-icons/react";
import { useIsInstanceAdmin, useIsMultiUser } from "../auth/authContext.ts";
import type { HandoffTarget, ProjectView, TaskListItem } from "@navi/shared";
import { outboundHolder } from "@navi/shared/handoff";
import { api } from "../lib/api.ts";
import { leavesOnArchive, type ArchivedOnOpen } from "../lib/archivedSelection.ts";
import { claimAction, isActionFresh } from "../lib/latestInteraction.ts";
import { useComposerSendKey } from "../lib/useComposerSendKey.ts";
import { upsertTask, useTasks } from "../lib/useTasks.ts";
import { handedOut, useOutboundState } from "./useOutboundState.ts";
import { TaskDetail } from "../task-detail/TaskDetail.tsx";
import { TeamView } from "../team/TeamView.tsx";
import { DuetView } from "../duet/DuetView.tsx";
import { StatusBar } from "./StatusBar.tsx";
import { useComposerActions } from "./useComposerActions.ts";
import { useProjectGroups } from "./useProjectGroups.ts";
import { useCommandsWiring } from "./useCommandsWiring.ts";
import { lastCreateProject, writeLastCreateProject } from "./lastCreateProject.ts";
import { useSidebarLayout } from "../lib/sidebarLayout.ts";
import { useTerminalDock } from "./useTerminalDock.ts";
import { TaskPlaceholder } from "./TaskPlaceholder.tsx";
import { useTaskBody } from "../lib/useTaskBody.ts";
import { WorkspaceSidebar } from "./WorkspaceSidebar.tsx";
import { useToast, WorkspaceToast } from "./WorkspaceToast.tsx";
import { projectSectionLabel, SettingsPage, type SettingsSection } from "../settings/SettingsPage.tsx";
import { readUrlSelection, writeUrlSelection, type AssistantOrigin, type ComposerState } from "./workspaceUrl.ts";
import { useBots } from "../bot/useBots.ts";
import { OpenBotContext } from "../bot/BotSourceChip.tsx";
import { useBotWorkspace } from "../bot/useBotWorkspace.tsx";
import { CreateBotDialog } from "../bot/CreateBotDialog.tsx";
import { railSubject } from "./railModel.ts";
import { CommandPalette } from "../overlays/CommandPalette.tsx";
import { RecallDialog } from "../recall/RecallDialog.tsx";
import { NotesPanel } from "../overlays/NotesPanel.tsx";
import { TaskComposerPanel, type ComposerDraft, type ComposerHome } from "../composer/TaskComposerPanel.tsx";
import { HomeTodo } from "./HomeTodo.tsx";
import { DeleteTaskDialog } from "../task-detail/DeleteTaskDialog.tsx";
import { CreateGroupDialog } from "../overlays/CreateEntityDialog.tsx";
import { CreateProjectDialog } from "../overlays/CreateProjectDialog.tsx";
import { useWorkspaceShortcuts } from "./useWorkspaceShortcuts.ts";
import { spreadVisibleTasks, useSidebarSpread } from "./useSidebarSpread.ts";
import { useSidebarTaskNavigation } from "./sidebarNavigation.ts";
import {
  readStoredScopeKind,
  resolveScopeKind,
  scopeTasks,
  TASK_MODE_LABEL,
  visibleInScope,
  writeStoredScopeKind,
  type TaskScope,
  type TaskScopeKind,
} from "./taskScope.ts";
import {
  readWorkspaceSidebarWidth,
  WORKSPACE_SIDEBAR_STORAGE_KEY,
} from "./WorkspaceResizeHandle.tsx";
import { pushTaskHistoryEntry, selectedTaskProjectId } from "./workspaceHistory.ts";
import { DevicePairingAlert } from "../auth/DevicePairingAlert.tsx";
import { HandoffApprovalAlert } from "../handoff/HandoffApprovalAlert.tsx";
import { visibleOnThisMachine } from "./taskTreeModel.ts";
import { HandoffDialog } from "../task-detail/HandoffDialog.tsx";
import { RemoteTaskDetail } from "../remote-task/RemoteTaskDetail.tsx";
import { useRemoteReturns } from "../remote-task/useRemoteReturns.ts";
import { useProjectGitAnnouncer } from "./useProjectGitAnnouncer.ts";
import { ChatView } from "../chat/ChatView.tsx";
import { AssistantView } from "../assistant/AssistantView.tsx";
import { readGitLocation } from "../git-workbench/navigation.ts";
import { useProjects } from "./useProjects.ts";
import { useNarrowPane } from "./useNarrowPane.ts";
import { TaskContentShown } from "../lib/taskViewing.ts";
import { ErrorBoundary, LoadFailure } from "../components/ErrorBoundary.tsx";
const GitWorkbench = lazy(() => import("../git-workbench/GitWorkbench.tsx").then((module) => ({ default: module.GitWorkbench })));

const ProjectTerminal = lazy(() => import("./ProjectTerminal.tsx").then((module) => ({ default: module.ProjectTerminal })));

const RetroView = lazy(() => import("../retro/RetroView.tsx").then((module) => ({ default: module.RetroView })));

export function WorkspaceShell() {
  const initial = readUrlSelection();
  const [gitOpen, setGitOpen] = useState(initial.view === "git");
  const [gitLocation, setGitLocation] = useState(readGitLocation);
  const [projectId, setProjectId] = useState<string | null>(initial.projectId);
  // 侧栏布局（docs/bots.md §7）：窄栏还是单栏。单栏没有「当前项目」可选，没选任务时上下文项目落在上次新建用的那个。
  const sidebarLayout = useSidebarLayout();
  const single = sidebarLayout === "single";
  const singleRef = useRef(single);
  singleRef.current = single;
  const { projects, ready: projectsReady, error: projectsError, lagging: projectsLagging, apply: setProjects, saveOrder: saveProjectOrder, setLocal: setProjectsLocal } =
    useProjects((rows) => setProjectId((current) => current && rows.some((project) => project.id === current) ? current : (singleRef.current ? lastCreateProject(rows)?.id : null) ?? rows[0]?.id ?? null));
  const currentProject = projects.find((project) => project.id === projectId) ?? null;
  const hasCurrentProject = currentProject !== null;
  const [taskId, setTaskId] = useState<string | null>(initial.taskId);
  // 窄栏上选中的 Bot：非空时侧栏和主区都是它的（railModel.ts）。项目上下文照旧留着。
  const [botId, setBotId] = useState<string | null>(initial.botId);
  const { bots, ready: botsReady, upsert: upsertBot, remove: removeBot } = useBots();
  const [createBotOpen, setCreateBotOpen] = useState(false);
  const [remoteSelection, setRemoteSelection] = useState<{ task: TaskListItem; target: HandoffTarget } | null>(null);
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(initial.settings);
  // 这一次进设置是冲着某张卡去的（报错文案里那条「设置 → 项目设置 → 预览」被点了），
  // 到位滚过去之后就摘掉，免得之后每次切回这一节都再滚一遍。
  const [settingsAnchor, setSettingsAnchor] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(initial.view === "palette");
  const [recallOpen, setRecallOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(initial.view === "chat");
  const [retroOpen, setRetroOpen] = useState(initial.view === "retro");
  const [assistantOrigin, setAssistantOrigin] = useState<AssistantOrigin | null>(initial.assistantOrigin);
  const assistantOpen = assistantOrigin !== null;
  const [notes, setNotes] = useState<{ projectId: string; noteId: string | null } | null>(initial.view === "notes" && initial.projectId ? { projectId: initial.projectId, noteId: initial.noteId } : null);
  // composer.draft 只承载「从别处带进来的一份内容」（随手记转任务）。用户自己敲的正文
  // 和附件不走这里 —— 它们存在全局草稿库里按项目留着（见 composer/composerDraft.ts），
  // 所以去聊天/看别的任务再回来，框里原样还在，不需要谁把它抬来抬去。
  const [composer, setComposer] = useState<ComposerState | null>(initial.view === "create" ? {} : null);
  const [reviewTaskId, setReviewTaskId] = useState<string | null>(initial.view === "review" ? initial.taskId : null);
  const [deleteTarget, setDeleteTarget] = useState<TaskListItem | null>(null);
  const [handoffTarget, setHandoffTarget] = useState<TaskListItem | null>(null);
  // 新建项目的弹层带着「为什么会弹出来」：被门禁拦下时是一句因果，用户主动点新建项目时是 null。
  const [createDialog, setCreateDialog] = useState<{ kind: "group" } | { kind: "project"; reason: string | null } | null>(null);
  const [collapsed, setCollapsed] = useState(() => window.localStorage.getItem("navi:sidebar-collapsed") === "1");
  const [sidebarWidth, setSidebarWidth] = useState(readWorkspaceSidebarWidth);
  // G C 的信号:每按一下加一,CommandsLauncher(侧栏顶行那颗 ▶)收到变化就开合弹层
  // (状态住在它那边)。侧栏收起 / 去设置页时它会重新挂载,所以那边按「挂载时那一格」比对。
  const [commandsPopSignal, setCommandsPopSignal] = useState(0);
  const isMultiUser = useIsMultiUser();
  const isInstanceAdmin = useIsInstanceAdmin();
  const canUseTerminal = !isMultiUser || isInstanceAdmin;
  // 项目主仓被切分支/拉取过之后重拉一次 ProjectHealth：侧栏胶囊上的分支名和「有未提交
  // 改动」那颗点都从它来，不跟着刷就会停在操作之前的样子。
  const [gitVersion, setGitVersion] = useState(0);
  const { tasks: localTasks, setTasks, loading: tasksLoading, snapshotReady: tasksReady, error: tasksError, connected, settlementVersion, refetch: refetchTasks, confirmedDeleteIds } = useTasks();
  // 接力出去的行，状态要跨机器问持有机才知道 —— 本机那一行停在交出去那一刻。
  // **这一问由用户按**（见 useOutboundState 顶部：自动轮询会没完没了地敲别人的服务器），
  // 所以没问过时列表里就是接力当时的状态，由 OutboundStatusBar 如实说出来。
  const {
    tasks, targets: handoffTargets, refreshTargets,
    refreshRemote, refreshing: outboundRefreshing, asked: outboundAsked, offline: offlinePeers,
  } = useOutboundState(localTasks);
  const outboundBar = useMemo(() => ({
    outboundCount: tasks.filter(handedOut).length,
    offlinePeers,
    asked: outboundAsked,
    refreshing: outboundRefreshing,
    onRefresh: () => { void refreshRemote(); },
  }), [tasks, offlinePeers, outboundAsked, outboundRefreshing, refreshRemote]);
  // 侧栏在看哪些任务：当前项目一家，还是进「任务模式」看所有项目里在跑 / 待验收的那些。
  // 它只影响**列表**；下面的 currentProject 仍是「新建任务 / 终端 / git 落在哪」的上下文，
  // 跟着选中的任务走。
  const [scopeKind, setScopeKind] = useState<TaskScopeKind>(() => resolveScopeKind(window.location.search, readStoredScopeKind()));
  // 单栏布局的列表是全部项目（taskScope 的 `projects`）；窄栏那一档（scopeKind）照旧记着，切回窄栏时还是它。
  const scope = useMemo<TaskScope>(
    () => single ? { kind: "projects" } : scopeKind === "tasks" ? { kind: "tasks" } : { kind: "project", projectId },
    [projectId, scopeKind, single],
  );
  const taskMode = scope.kind === "tasks";
  useEffect(() => { writeStoredScopeKind(scopeKind); }, [scopeKind]);
  const spread = useSidebarSpread(tasks, scope, settlementVersion);

  // 「哪一下算发送」这一档在这里拉一次就够（整页共用一份，见 useComposerSendKey.ts）。
  // 挂在这一层是因为输入框散在全站，有几个（侧聊、duet 关口）不显示提示文案因而不会
  // 自己订阅——漏掉它们的表现是「设置改了，偏偏那几个框还按老规矩」。
  useComposerSendKey();
  // 提示的寿命（常规两秒多自己走 / 长报错等用户收，两条通道互不打断）都在 WorkspaceToast.tsx 里。
  const { toasts, notify, dismiss: dismissToast } = useToast();
  // 底部坞的会话账本：开着哪几个终端、哪个在前台、抽屉展开没有。住在这一层是因为 tab 条摆在
  // 状态栏上（StatusBar），抽屉收起时它照样要说得出还有什么活着。
  const reorderProjects = useCallback((projectIds: string[]) => {
    saveProjectOrder(projectIds, (error) => notify(error instanceof Error ? `项目顺序没存上：${error.message}` : "项目顺序没存上"));
  }, [saveProjectOrder, notify]);
  const terminal = useTerminalDock({ project: currentProject, enabled: canUseTerminal, notify });
  const remoteReturns = useRemoteReturns(notify);
  // 主仓 git 操作落定时那一句话挂在这一层，为的是**盖得住切项目**：分支胶囊跟着当前项目
  // 卸载，操作跑一半切走，结果就没人认领了。
  useProjectGitAnnouncer(notify, () => setGitVersion((value) => value + 1));

  const { groups, refresh: refreshGroups, write: writeGroups } = useProjectGroups(projectId, notify);

  // 开着的这一条归档了要不要退出（lib/archivedSelection.ts）：打开时就已归档的照常开着。
  const archivedOnOpen = useRef<ArchivedOnOpen>(null);
  // 每打开一次重新认（排在下面那段之前跑）：收起之后再从链接打开同一条，算新的一次打开。
  useEffect(() => { archivedOnOpen.current = null; }, [taskId]);
  const leavesSelected = (task: Pick<TaskListItem, "id" | "archived">) => {
    const verdict = leavesOnArchive(archivedOnOpen.current, task, settingsSection === "archive");
    archivedOnOpen.current = verdict.seen;
    return verdict.leave;
  };
  useEffect(() => {
    if (!projectsReady || tasksLoading || !taskId) return;
    const taskProjectId = selectedTaskProjectId(tasks, taskId);
    if (taskProjectId && taskProjectId !== projectId) {
      setProjectId(taskProjectId);
      return;
    }
    const task = tasks.find((item) => item.id === taskId);
    if (task) {
      if (leavesSelected(task) || !visibleOnThisMachine(task)) setTaskId(null);
      return;
    }
    let alive = true;
    api.task(taskId).then((loaded) => {
      if (!alive) return;
      if (leavesSelected(loaded) || !visibleOnThisMachine(loaded)) {
        setTaskId((current) => current === taskId ? null : current);
        return;
      }
      setTasks(current => upsertTask(current, loaded));
      setProjectId(loaded.projectId);
    }).catch(() => {
      if (alive) setTaskId((current) => current === taskId ? null : current);
    });
    return () => { alive = false; };
  }, [projectId, projectsReady, setTasks, settingsSection, taskId, tasks, tasksLoading]);

  useEffect(() => {
    const projectAvailable = !projectsReady || hasCurrentProject;
    writeUrlSelection({ scopeKind, projectId, botId, taskId, settingsSection, git: gitOpen ? gitLocation : null, notes, assistantOrigin, retroOpen, chatOpen: chatOpen && projectAvailable, composerOpen: !!composer && projectAvailable, paletteOpen, reviewOpen: !!reviewTaskId && reviewTaskId === taskId });
  }, [assistantOrigin, botId, chatOpen, composer, gitOpen, gitLocation, hasCurrentProject, notes, paletteOpen, projectId, projectsReady, retroOpen, reviewTaskId, scopeKind, settingsSection, taskId]);
  // 链接里的 Bot 不是我的（或者已经删了）：退回项目那一档，别停在一个画不出来的占位上。
  useEffect(() => { if (botsReady && botId && !bots.some((bot) => bot.id === botId)) setBotId(null); }, [botId, bots, botsReady]);
  // 不变量：主区摆着项目里的东西（任务、接力出去的任务、新建面板、随手记）时，窄栏选中的就不是 Bot ——
  // 窄栏、侧栏、快捷键、窄屏都按主体认「在看谁」，主区却已经是某个项目的了。打开这些东西的入口散在各处
  // （搜索、回顾、助手、聊天、接力回本机、链接……），收在这一处而不是逐个入口去记。布局阶段改，不闪那一帧。
  // 例外是它自己派的任务（docs/bots.md §7）：从它那一栏点开的任务页，左边仍是它。列表里还没有这条时先不判，读回来再说。
  const openedTask = taskId ? tasks.find((task) => task.id === taskId) : undefined;
  const botOwnsTask = !!taskId && (!openedTask || openedTask.dispatchedByBot?.botId === botId);
  useLayoutEffect(() => {
    if (botId && ((taskId && !botOwnsTask) || remoteSelection || composer || notes)) setBotId(null);
  }, [botId, botOwnsTask, composer, notes, remoteSelection, taskId]);

  useEffect(() => {
    const onPopState = () => {
      const next = readUrlSelection();
      setGitOpen(next.view === "git"); setGitLocation(readGitLocation());
      // 回退到的那条历史记录说了算，不回落 localStorage：它记的是「上次用的那档」，
      // 拿它覆盖会让后退退回一个用户没去过的作用域。
      setScopeKind(resolveScopeKind(window.location.search, null));
      setProjectId(next.projectId);
      setBotId(next.botId);
      setTaskId(next.taskId);
      setSettingsSection(next.settings);
      setPaletteOpen(next.view === "palette");
      setChatOpen(next.view === "chat");
      setRetroOpen(next.view === "retro");
      setAssistantOrigin(next.view === "assistant" ? "workspace" : null);
      setNotes(next.view === "notes" && next.projectId ? { projectId: next.projectId, noteId: next.noteId } : null);
      setComposer(next.view === "create" ? {} : null);
      setReviewTaskId(next.view === "review" ? next.taskId : null);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => { window.localStorage.setItem("navi:sidebar-collapsed", collapsed ? "1" : "0"); }, [collapsed]);
  useEffect(() => { window.localStorage.setItem(WORKSPACE_SIDEBAR_STORAGE_KEY, String(sidebarWidth)); }, [sidebarWidth]);

  useEffect(() => {
    if (projectsReady && !hasCurrentProject) { setChatOpen(false); setComposer(null); }
  }, [hasCurrentProject, projectsReady]);
  useEffect(() => {
    if (!projectId || !currentProject) return;
    let alive = true;
    api.projectHealth(projectId).then((health) => {
      if (!alive) return;
      setProjectsLocal((current) => current.map((project) => project.id === projectId ? { ...project, health } : project));
    }).catch(() => {});
    return () => { alive = false; };
  }, [currentProject?.repoPath, gitVersion, projectId, settlementVersion]);

  const selectedTask = tasks.find((task) => task.id === taskId && task.projectId === projectId && visibleOnThisMachine(task)) ?? null;
  // 列表行不带正文（TaskListItem），详情面三种视图都要完整 Task —— 选中哪个补哪个。
  // 补到之前 selectedFullTask 是 null，主区先用占位卡显示这个任务的身份（标题、状态），
  // 不是空白：正文只是详情面的一小块，没到手不该让整个任务看起来还没打开。
  const selectedFullTask = useTaskBody(selectedTask);
  const narrowPane = useNarrowPane(assistantOpen ? "assistant" : retroOpen ? "retro" : chatOpen && currentProject ? "chat" : composer && currentProject ? "composer"
    : remoteSelection ? `remote:${remoteSelection.task.id}` : taskId ? `task:${taskId}` : botId ? `bot:${botId}` : null);
  const { toContent } = narrowPane;
  const loadError = projectsError ?? tasksError;
  const homeRows = useMemo(
    () => scopeTasks(tasks.filter((task) => !task.archived && visibleInScope(task, scope)), scope)
      .filter((task) => task.parentId === null),
    [scope, tasks],
  );
  const activeTaskCount = homeRows.length;
  // J/K 的顺序**只认屏幕**（见 sidebarNavigation）；这份模型顺序只在侧栏**收起**时当退路 ——
  // 那时屏幕上根本没有这份列表。筛选开着时它也得跟着筛，判据与 TaskTree 共用。
  const sidebarFallbackOrder = useMemo(
    () => spreadVisibleTasks(tasks, scope, spread.filter),
    [scope, spread.filter, tasks],
  );
  const updateTask = useCallback((updated: TaskListItem) => setTasks(current => upsertTask(current, updated)), [setTasks]);
  const openLocalOwnership = useCallback((task: TaskListItem) => {
    setGitOpen(false); setChatOpen(false); setAssistantOrigin(null); setRetroOpen(false);
    updateTask(task);
    pushTaskHistoryEntry(task, window, scopeKind);
    setRemoteSelection(null);
    setProjectId(task.projectId);
    setTaskId(task.id);
    setComposer(null);
    setNotes(null);
    setReviewTaskId(null);
    setSettingsSection(null);
    void refetchTasks({ silent: true });
  }, [refetchTasks, scopeKind, updateTask]);
  // 本页删除走 deleteTask 这个汇聚点,登记进 useTasks 的共享失效记录(confirmedDeleteIds);
  // 另一页面删除的,由 refetch 按「发起时已存在、快照里没有」裁决后记进同一份(第 8 轮
  // 审查:跨页删除已被权威列表追平后,迟到回写不得再复活)。
  const deleteTask = useCallback((deletedId: string) => {
    confirmedDeleteIds.current.add(deletedId);
    setTasks((current) => current.filter((task) => task.id !== deletedId));
    setTaskId((current) => current === deletedId ? null : current);
  }, [confirmedDeleteIds, setTasks]);
  // 选具体项目 = 退回单项目态：在下拉里点了某个项目，还继续按任务模式的口径列表的话，那次点击就白点了。
  const selectProject = (nextProjectId: string) => { setBotId(null); setGitOpen(false); setChatOpen(false); setAssistantOrigin(null); setScopeKind("project"); setProjectId(nextProjectId); setTaskId(null); setRemoteSelection(null); setComposer(null); setNotes(null); setReviewTaskId(null); setSettingsSection(null); };
  // 切到「任务模式」只换列表的口径，不动选中的任务和上下文项目 —— 你正看着的那条还在，
  // 只是周围换成了所有项目里在跑 / 待验收的行（它自己若不在这两档里，列表上不出现，但仍开着）。
  const selectTaskMode = () => { setBotId(null); setGitOpen(false); setScopeKind("tasks"); setSettingsSection(null); };
  // 选 Bot 跟选项目一样是换「在看谁」：主区回到它那一页（对话由 Bot 页面接上），开着的任务、新建、聊天都收掉。
  // 侧栏收着时在窄栏上点一下 = 换个人看并把侧栏拉开（收起只是不想看列表，点了就是想看了）。
  const fromRail = <A extends unknown[]>(select: (...args: A) => void) => (...args: A) => { setCollapsed(false); select(...args); };
  const selectBot = (nextBotId: string) => { setBotId(nextBotId); setGitOpen(false); setChatOpen(false); setAssistantOrigin(null); setRetroOpen(false); setTaskId(null); setRemoteSelection(null); setComposer(null); setNotes(null); setReviewTaskId(null); setSettingsSection(null); spread.close(); };
  // G T 是**来回**切而不是单向进入：一个按两下就能进的档位，得能用同样两下退出去，否则
  // 第二次按下去没反应，只会被读成「快捷键坏了」。退回单项目态时同样不动选中的任务 ——
  // 上下文项目一直跟着它走，所以退出去看到的就是它所在的那个项目。
  //
  // 设置页要让路：它是**整页替换**，侧栏根本不在屏幕上，只切口径等于按下去什么都没发生。
  // 聊天 / 助手页不用让路 —— 侧栏还在旁边，列表换没换一眼就看得见，把人踢出对话反而更糟。
  const toggleTaskMode = () => {
    // 单栏布局没有任务模式这一档（列表一直是全部项目）。
    if (single) return;
    setGitOpen(false);
    setSettingsSection(null);
    // 停在 Bot 上时没有「来回」可言：G T 就是进任务模式。
    if (botId) { setBotId(null); setScopeKind("tasks"); return; }
    setScopeKind((kind) => kind === "tasks" ? "project" : "tasks");
  };
  // 任务模式里出站行就摆在列表里，点开当然得能进去 —— 进的是持有机上那份实时会话
  // （RemoteTaskDetail），跟点开本机任务一样是「打开这条任务」，只是活在别的机器上。
  // 认哪台机器由 shared 的 outboundHolder 说了算（换过地址的按名字认回同一台）。
  //
  // **先把接力设置现取一遍**再认：`handoffTargets` 是跟着轮询走的缓存，用户在设置页改完
  // 地址、页面没重新挂载时它还是旧的。而后端解析持有机用的是当前设置 —— 拿旧地址发过去
  // 只会换回一个「持有机与请求目标不一致」的 409，屏幕上就成了「状态看着恢复了，点开却
  // 打不开」。取不到就退回缓存那份，总比不让点强。
  //
  // 这一问是个真实的异步窗口，所以要**过期就整个作废**（审查第 1 轮抓到的是缺了这道闸：
  // 按 K 去看另一台机器上那条，还没打开就点回本机任务，主区过一会儿自己又跳成远端那条）。
  // 判据见 useLatestInteraction —— 这期间用户再动一下手（哪怕点的是同一条任务），这次
  // 打开就不许再写任何东西：连那句「请在持有它的机器上继续」也不提，他早就看着别的了。
  // 它顺带也把「两条在途的远端打开」收了口：后领的号作废先领的，只有最后发起的那条落地。
  const openOutboundTask = async (task: TaskListItem, options?: { keepSpread?: boolean }) => {
    const token = claimAction();
    const latest = await refreshTargets().catch(() => handoffTargets);
    if (!isActionFresh(token)) return;
    const holder = outboundHolder(task.handoff, latest);
    if (holder) { selectRemoteTask(task, holder, options); return; }
    notify("任务已接力到另一台机器，请在当前持有它的机器上继续");
  };
  // keepSpread：J/K 在铺开态里只是挪选中行，右边那两列还得接着看；点行或按 Enter 才算「选定了」，
  // 那时候铺开自己收起来把主区还回去。
  const selectTask = (task: TaskListItem, options?: { keepSpread?: boolean }) => {
    setGitOpen(false); setChatOpen(false); setAssistantOrigin(null); setRetroOpen(false);
    if (!visibleOnThisMachine(task)) {
      void openOutboundTask(task, options);
      return;
    }
    pushTaskHistoryEntry(task, window, scopeKind);
    setProjectId(task.projectId);
    setTaskId(task.id);
    setRemoteSelection(null);
    setComposer(null);
    setNotes(null);
    setReviewTaskId(null);
    setSettingsSection(null);
    if (!options?.keepSpread) spread.close();
  };
  // keepSpread 跟本机任务一个意思（见 selectTask）：J/K 在铺开态里挪到「其他机器」那一节
  // 的行上，也只是挪选中行 —— 铺开不该因为下一行恰好在别的机器上就自己收了。
  const selectRemoteTask = (task: TaskListItem, target: HandoffTarget, options?: { keepSpread?: boolean }) => {
    setGitOpen(false); setChatOpen(false); setAssistantOrigin(null); setRetroOpen(false);
    setProjectId(task.projectId);
    setTaskId(null);
    setRemoteSelection({ task, target });
    setComposer(null);
    setNotes(null);
    setReviewTaskId(null);
    setSettingsSection(null);
    if (!options?.keepSpread) spread.close();
  };
  const selectTaskById = (nextTaskId: string) => {
    const target = tasks.find((task) => task.id === nextTaskId);
    if (target) selectTask(target);
    else api.task(nextTaskId).then((task) => { updateTask(task); selectTask(task); }).catch(() => notify("关联任务不存在或读取失败"));
  };
  // 新建任务 / 随手记 / 分组都得先有个项目落脚。首次装完一个项目都没有时，这些入口以前是
  // 静默 return —— 屏幕上什么都不动，只会被读成「按钮坏了」。统一在这里挡：说清为什么，
  // 并把唯一能往下走的那一步（新建项目）直接摆出来；已有项目只是没选中时才只提示。
  //
  // 原因得说**两遍**且落点不同：toast 两秒多就自己走了，而弹层会一直开着 —— 只靠 toast
  // 的话，用户一眨眼错过，剩下的就是一个没头没尾的「新建项目」框，照样答不上「我点的是
  // 新建任务，怎么跳这儿来了」。所以同一句因果也交给弹层带着（reason）。
  const requireProject = (action: string): ProjectView | null => {
    if (currentProject) return currentProject;
    if (projects.length) { notify(`先选择一个项目再${action}`); return null; }
    notify(`还没有项目，先创建一个项目再${action}`);
    setCreateDialog({ kind: "project", reason: `还没有项目，${action}得先有一个落脚的项目。` });
    return null;
  };
  const openNotes = (nextProjectId = projectId, noteId: string | null = null) => {
    setGitOpen(false);
    if (!nextProjectId) { requireProject(noteId ? "写随手记" : "看随手记"); return; }
    setProjectId(nextProjectId);
    setRemoteSelection(null);
    setSettingsSection(null);
    setComposer(null);
    setNotes({ projectId: nextProjectId, noteId });
  };
  // 设置页里项目那几节（项目设置 / 成员 / 分组 / 已归档）没有项目就只有一句空话，进去等于
  // 撞墙 —— 命令面板里的「分组管理」「项目设置」走的正是这里，所以门禁挡在入口而不是页内。
  // 项目行被改过之后换掉手里那一份。设置页和新建面板都会写项目（名称、目录、起手式、
  // 默认工作目录），写完不换的话，界面上还拿着旧值 —— 新建面板尤其明显：它一关就卸载，
  // 下次打开是按 project 重新初始化的（第 1 轮审查 P1）。
  const applyProjectUpdate = (updated: ProjectView) =>
    setProjects((current) => current.map((project) => project.id === updated.id ? updated : project));
  // 不经过上面那条回调的改动（验收台上就地改门禁基准、别的页面、别的人）由 useProjects 按服务端
  // 事件重读对上。
  const openSettings = (section: SettingsSection = "executors", anchor: string | null = null) => {
    setGitOpen(false);
    const scopedLabel = projectSectionLabel(section);
    if (scopedLabel && !requireProject(`打开「${scopedLabel}」`)) return;
    setRemoteSelection(null);
    setSettingsSection(section);
    setSettingsAnchor(anchor);
    setComposer(null);
    setNotes(null);
    setPaletteOpen(false);
  };
  // 设置页的正门：项目下拉里那颗「设置」、快捷键 G S 和桌面版菜单的「设置…」共用它。分开写迟早漂成两个落点，
  // 而按钮上标着的键位一旦和按钮本身各去各的地方，那行 kbd 就成了句假话。
  const openSettingsHome = () => openSettings();
  // macOS 桌面版菜单里的「设置…」（⌘,）递来的一声（desktop/macos BrowserWindowController.showSettings）。
  const openSettingsHomeRef = useRef(openSettingsHome);
  openSettingsHomeRef.current = openSettingsHome;
  useEffect(() => {
    const open = () => openSettingsHomeRef.current();
    window.addEventListener("navi:open-settings", open);
    return () => window.removeEventListener("navi:open-settings", open);
  }, []);
  // targetProjectId：单栏布局里「新建…」（上次用的项目）和项目那一行的「在此项目新建」点名要建到哪。换了项目就
  // 不再开着原来那条任务 —— 上下文项目跟着选中的任务走（见上面那段同步），两样不能各指一个项目。
  const openComposer = (draft?: ComposerDraft, targetProjectId?: string) => {
    const target = targetProjectId ? projects.find((project) => project.id === targetProjectId) ?? null : null;
    if (!target && !requireProject("新建任务")) return;
    if (target && target.id !== projectId) { setProjectId(target.id); setTaskId(null); }
    setRemoteSelection(null);
    setGitOpen(false); setChatOpen(false); setAssistantOrigin(null); setRetroOpen(false);
    setSettingsSection(null);
    setNotes(null);
    setComposer((current) => draft ? { draft } : current ?? { draft: null });
  };
  // 换上下文项目（单栏里常用命令弹层说的是别的项目，在里面点了「管理」「看日志」）：选中的任务跟着项目走，
  // 换了项目它就不再开着。
  const enterProject = (nextProjectId: string) => { setProjectId(nextProjectId); setTaskId(null); setRemoteSelection(null); };
  const openComposerIn = (targetProjectId: string) => { writeLastCreateProject(targetProjectId); openComposer(undefined, targetProjectId); };
  // 「新建…」/ C：窄栏布局建到当前项目；单栏布局建到上次用的那个（没有就当前项目），打开后在标题行上还能换。
  const openNewTask = () => openComposer(undefined, single ? lastCreateProject(projects)?.id : undefined);
  // 新建框标题行上换了项目（单栏布局）：写了一半的东西由面板交过来（carry），并进新项目的草稿。首页卡片上
  // 没写东西时换项目只换项目、留在首页；写了东西就展开成新建面板接着写，免得种子没地方落。
  const switchComposerProject = (nextProjectId: string, carry: ComposerDraft | null) => {
    writeLastCreateProject(nextProjectId);
    setProjectId(nextProjectId);
    setTaskId(null);
    setRemoteSelection(null);
    if (carry) setComposer({ draft: carry });
  };
  const openChat = () => {
    setGitOpen(false);
    if (!requireProject("打开聊天")) return;
    setTaskId(null);
    setRemoteSelection(null);
    setSettingsSection(null);
    setNotes(null);
    setComposer(null);
    setAssistantOrigin(null);
    setRetroOpen(false);
    setChatOpen(true);
    spread.close();
  };
  // 工作回顾是主区里的一整页（同聊天）：侧栏还在，换项目它跟着换；点开任务就走开。
  const openRetro = () => {
    setGitOpen(false); setChatOpen(false); setAssistantOrigin(null); setComposer(null); setNotes(null);
    setTaskId(null); setRemoteSelection(null); setSettingsSection(null); setPaletteOpen(false);
    setRetroOpen(true);
    spread.close();
  };
  const botWorkspace = useBotWorkspace({ botId, bots, taskId, retroOpen, single, projects, allTasks: tasks, selectBot: toContent(selectBot),
    selectTask: toContent(selectTask), openRetro: toContent(openRetro), upsertBot, removeBot, notify });
  const openAssistant = () => {
    setGitOpen(false);
    setAssistantOrigin((current) => current ?? (composer && hasCurrentProject
      ? { kind: "composer", composer } : chatOpen && hasCurrentProject ? "chat" : "workspace"));
    setChatOpen(false);
    setRetroOpen(false);
    setTaskId(null);
    setRemoteSelection(null);
    setSettingsSection(null);
    setNotes(null);
    setComposer(null);
    spread.close();
  };
  const closeAssistant = () => {
    const canReturnToProject = !projectsReady || hasCurrentProject;
    setAssistantOrigin(null);
    setChatOpen(assistantOrigin === "chat" && canReturnToProject);
    if (assistantOrigin && typeof assistantOrigin === "object" && canReturnToProject) {
      setComposer((current) => current ?? assistantOrigin.composer);
    }
  };
  const { applyTaskSnapshots, createTask, dropComposerSeed, createComposerGroup } = useComposerActions({
    setTasks, confirmedDeleteIds, setComposer, setTaskId, setRemoteSelection, scopeKind, currentProject, writeGroups, notify,
  });
  // 新建面板和首页是同一个组件、同一个 key：从首页点「全部选项」展开、或从面板 Esc 退回首页，
  // React 认作同一个实例，写到一半的东西和选好的执行器、工作目录都不丢（见 ComposerHome）。
  const composerPanel = (project: ProjectView, home?: ComposerHome) => <TaskComposerPanel key={`composer:${project.id}`} project={project} groups={groups} tasks={tasks} initialDraft={home ? null : composer?.draft} onDraftSeeded={dropComposerSeed} onCancel={() => setComposer(null)} onCreated={createTask} onTasksSynced={applyTaskSnapshots} onCreateGroup={createComposerGroup} onProjectUpdated={applyProjectUpdate} notify={notify} home={home} projectChoice={single ? { projects, onChange: switchComposerProject } : undefined} />;

  // J/K 挪一格：顺序只认屏幕上那份列表（见 sidebarNavigation），所以展开/收起团队执行者、
  // 折叠项目分组、年龄闸那几档都自动跟着走，不必在这里重算一份。
  const navigateSidebar = useSidebarTaskNavigation({
    tasks,
    fallbackOrder: sidebarFallbackOrder,
    selectedTaskId: taskId,
    selectedRemoteTaskId: remoteSelection?.task.id ?? null,
    // keepSpread：铺开态里 J/K 只挪选中行，右边那两列还得接着看（见 selectTask）。
    onTask: (task) => selectTask(task, { keepSpread: true }),
  });

  useWorkspaceShortcuts({
    // 这颗开关只管列表导航那几颗单键（j/k/f/c/Shift+R/q）：换了界面它们就没有落点。
    // `G …` 一族、R 和 N 不受它约束，在聊天 / 助手 / 设置页照样按得到（见 useWorkspaceShortcuts）。
    enabled: !gitOpen && !settingsSection && !chatOpen && !assistantOpen && !retroOpen && !botId,
    paletteOpen,
    composerOpen: composer !== null,
    spreadOpen: spread.open,
    onNavigate: navigateSidebar,
    onTogglePalette: () => setPaletteOpen((value) => !value),
    onCreate: openNewTask,
    onToggleSpread: () => { if (collapsed) setCollapsed(false); spread.toggle(); },
    onCloseSpread: spread.close,
    onToggleTaskMode: toggleTaskMode,
    // G S 进设置，落点和项目下拉里那颗「设置」完全一样（见 openSettingsHome）。
    onOpenSettings: openSettingsHome,
    // G C / G Z 跟状态栏上那两颗按钮完全同一条路;没权限(多人模式非管理员)就没有落点。
    onToggleCommands: () => { if (canUseTerminal) setCommandsPopSignal((value) => value + 1); },
    onToggleTerminal: () => { if (canUseTerminal && currentProject) terminal.toggle(); },
    onOpenRecall: () => setRecallOpen(true),
    onOpenRetro: toContent(openRetro),
    // 和命令面板里「新建随手记」同一条路：没选项目时由 openNotes 提示先选一个。
    onNewNote: () => openNotes(currentProject?.id ?? null, "__new__"),
  });

  const dropSettingsAnchor = useCallback(() => setSettingsAnchor(null), []);
  const notesProject = notes ? projects.find((project) => project.id === notes.projectId) ?? null : null;
  // 终端开的是**宿主机上的一个真 shell**,项目目录只是起始 cwd(一条 `cd /` 就出去了),
  // 所以多人模式下它是实例管理员专属(§四)。后端已经 403,状态栏连入口一起收掉 ——
  // 留一颗按不动的按钮只会让人以为功能坏了。入口在全局状态栏(StatusBar),不再挤任务顶栏;
  // 常用命令则相反,它是项目级的东西,入口在侧栏顶行(CommandsLauncher)。
  //
  // 终端和状态栏是**同一条底部坞**(设计稿:横贯窗口、压在状态栏正上方),所以它和状态栏
  // 一样挂在 workspace-system-layout 上、三个视图分支都带着 —— 不再是工作区主区里的一块。
  // 于是从设置 / Git 工作台点「终端」或「日志」就地展开即可,不用先把人踢回工作区。
  const statusBar = (
    <StatusBar
      currentProject={currentProject}
      taskMode={taskMode}
      canUseTerminal={canUseTerminal}
      connected={connected}
      terminal={terminal}
    />
  );
  // 常用命令那颗 ▶ 住在侧栏(WorkspaceSidebar → CommandsLauncher),这里只把它要的线接好。
  const commandsWiring = useCommandsWiring({
    canUseTerminal,
    openSignal: commandsPopSignal,
    projectId,
    terminal,
    enterProject,
    onManage: () => openSettings("project", "commands"),
  });
  const handoffAlert = (
    <div className="handoff-approval-slot">
      <DevicePairingAlert notify={notify} />
      <HandoffApprovalAlert notify={notify} onOpenSettings={() => openSettings("defaults")} />
    </div>
  );
  // 底部坞的上半截:横贯整个窗口、和状态栏连成一条,而不是缩在主区卡片里。
  // 三个视图分支都渲染它(和 statusBar 同进同出),项目不变就不重挂 —— 切到设置 / Git
  // 时终端里的现场原样留着。
  const terminalDock = (terminal.open || terminal.tabs.length > 0) && currentProject && canUseTerminal
    ? <ErrorBoundary key={currentProject.id} fallback={() => <LoadFailure what="终端" onClose={terminal.hide} />}><Suspense fallback={null}><ProjectTerminal key={currentProject.id} project={currentProject} dock={terminal} notify={notify} /></Suspense></ErrorBoundary>
    : null;
  const overlays = <>
    <CommandPalette open={paletteOpen} projects={projects} currentProject={currentProject} tasks={tasks} selectedTask={selectedTask} groups={groups} onClose={() => setPaletteOpen(false)} onProject={selectProject} onTaskMode={single ? undefined : () => { selectTaskMode(); setPaletteOpen(false); }} onTask={selectTask} onTaskUpdated={updateTask} onNote={openNotes} onComposer={openNewTask} onNewGroup={() => { if (requireProject("新建分组")) setCreateDialog({ kind: "group" }); }} onNewProject={() => setCreateDialog({ kind: "project", reason: null })} onDeleteTask={setDeleteTarget} onSettings={openSettings} onRetro={toContent(openRetro)} notify={notify} />
    <RecallDialog open={recallOpen} fallbackOrder={sidebarFallbackOrder} tasks={tasks} projects={projects} currentTaskId={taskId} onClose={() => setRecallOpen(false)} onTask={selectTask} notify={notify} />
    {notes && notesProject && <NotesPanel key={`${notes.projectId}:${notes.noteId ?? "list"}:${sidebarLayout}`} project={notesProject} projects={single ? projects : undefined} initialNoteId={notes.noteId} onClose={() => setNotes(null)} onTask={(nextTaskId) => { const task = tasks.find((row) => row.id === nextTaskId); if (task) selectTask(task); else api.task(nextTaskId).then(selectTask).catch(() => notify("关联任务读取失败")); setNotes(null); }} onConvert={(draft, noteProjectId) => openComposer(draft, noteProjectId)} notify={notify} />}
    {deleteTarget && <DeleteTaskDialog task={deleteTarget} onClose={() => setDeleteTarget(null)} onDeleted={(ids) => { ids.forEach(deleteTask); setDeleteTarget(null); }} notify={notify} />}
    {handoffTarget && <HandoffDialog task={handoffTarget} onClose={() => setHandoffTarget(null)} onTaskUpdate={updateTask} onOpenRemote={selectRemoteTask} notify={notify} />}
    {createDialog?.kind === "project" && <CreateProjectDialog projects={projects} reason={createDialog.reason} notify={notify} onClose={() => setCreateDialog(null)} onCreated={(created) => { const existing = projects.some(project => project.id === created.id); setProjects((current) => current.some(project => project.id === created.id) ? current : [...current, created]); setBotId(null); setScopeKind("project"); setProjectId(created.id); setTaskId(null); setSettingsSection(null); setCreateDialog(null); notify(existing ? "已打开项目" : "项目已创建"); }} />}
    {createDialog?.kind === "group" && currentProject && <CreateGroupDialog onClose={() => setCreateDialog(null)} onCreate={async (name, mode) => { try { const created = await api.createGroup({ projectId: currentProject.id, name, mode }); writeGroups(currentProject.id, (current) => [...current, created]); setCreateDialog(null); notify("分组已创建"); } catch (error) { notify(error instanceof Error ? error.message : "分组创建失败"); } }} />}
    {botWorkspace.overlays}
    {createBotOpen && <CreateBotDialog notify={notify} onClose={() => setCreateBotOpen(false)} onCreated={(bot) => { upsertBot(bot); setCreateBotOpen(false); selectBot(bot.id); }} />}
    <WorkspaceToast toasts={toasts} onDismiss={dismissToast} onOpenSettings={openSettings} />
  </>;
  if (gitOpen && !settingsSection) return <><div className="workspace-system-layout"><div>{handoffAlert}</div><div className="workspace-git-page">{currentProject ? <ErrorBoundary fallback={() => <LoadFailure what="Git 工作台" onClose={() => setGitOpen(false)} />}><Suspense fallback={<div className="workspace-load-error">正在打开 Git 工作台…</div>}><GitWorkbench key={`${currentProject.id}:${gitLocation.root || ""}:${gitLocation.taskId || ""}`} projectId={currentProject.id} projectName={currentProject.name} projects={projects} root={gitLocation.root} taskId={gitLocation.taskId} view={gitLocation.view} initialRef={gitLocation.ref} initialCommit={gitLocation.commit} onAssist={(body) => openComposer({ body, attachments: [] })} notify={notify} onExit={() => { setGitOpen(false); if (gitLocation.taskId) void selectTaskById(gitLocation.taskId); }} openTask={(id) => { setGitOpen(false); void selectTaskById(id); }} /></Suspense></ErrorBoundary> : <div className="workspace-load-error">{loadError?.message || (projectsReady ? "项目不存在或不可访问" : "正在读取项目…")}<button onClick={() => setGitOpen(false)}>返回 Navi</button></div>}</div>{terminalDock}{statusBar}</div>{overlays}</>;
  if (settingsSection) return <><div className="workspace-system-layout"><div>{handoffAlert}</div><SettingsPage
    section={settingsSection}
    anchor={settingsAnchor}
    onAnchorSettled={dropSettingsAnchor}
    project={currentProject}
    tasks={tasks}
    groups={groups}
    onSection={(section, anchor) => { setSettingsSection(section); setSettingsAnchor(anchor ?? null); }}
    onBack={() => setSettingsSection(null)}
    onProjectUpdated={applyProjectUpdate}
    projectsLagging={projectsLagging}
    onProjectDeleted={(deletedId) => { setProjects((current) => { const next = current.filter((project) => project.id !== deletedId); setProjectId(next[0]?.id ?? null); return next; }); setSettingsSection(null); }}
    onTaskUpdated={updateTask}
    onGroupsChanged={refreshGroups}
    notify={notify}
  />{terminalDock}{statusBar}</div>{overlays}</>;

  return (
    <><div className="workspace-system-layout">{handoffAlert}<div className={`workspace-shell${single && !(collapsed && !narrowPane.narrow) ? " is-single" : ""}${spread.laidOut ? " is-spread" : ""}${chatOpen ? " is-chat" : ""}${assistantOpen ? " is-assistant" : ""}${narrowPane.pane === "both" ? "" : ` is-narrow-${narrowPane.pane}`}`} style={{ "--workspace-sidebar-width": `${sidebarWidth}px` } as CSSProperties}>
      <WorkspaceSidebar layout={sidebarLayout} projects={projects} bots={bots} subject={railSubject(scopeKind, projectId, botId)} selectedBotId={botId} currentProject={currentProject} scope={scope} tasks={tasks} selectedTaskId={taskId} selectedRemoteTaskId={remoteSelection?.task.id ?? null} collapsed={collapsed && !narrowPane.narrow} spread={spread} width={sidebarWidth} onWidthChange={setSidebarWidth} onProject={fromRail(selectProject)} onTaskMode={fromRail(selectTaskMode)} onBot={toContent(fromRail(selectBot))} onNewBot={() => setCreateBotOpen(true)} onTask={toContent(selectTask)} onRemoteTask={toContent(selectRemoteTask)} onHandoffFinished={() => refetchTasks({ silent: true }).then(() => {})} onQueueChanged={() => refetchTasks({ silent: true }).then(() => {})} outbound={outboundBar} onOpenTerminal={currentProject && canUseTerminal ? terminal.reveal : null} commands={commandsWiring} notify={notify} onToggleCollapsed={() => { spread.close(); setCollapsed((value) => !value); }} onSearch={() => setPaletteOpen(true)} onOpenRecall={() => setRecallOpen(true)} onNotes={() => openNotes()} onRetro={toContent(openRetro)} retroOpen={retroOpen} onChat={toContent(openChat)} chatOpen={chatOpen} onAssistant={toContent(openAssistant)} assistantOpen={assistantOpen} onCreate={toContent(openNewTask)} onCreateIn={toContent(openComposerIn)} onNewProject={() => setCreateDialog({ kind: "project", reason: null })} onReorderProjects={reorderProjects} onSettings={openSettingsHome} botSidebar={botWorkspace.sidebar} />
      <TaskContentShown.Provider value={narrowPane.pane !== "list"}><OpenBotContext.Provider value={{ open: toContent(fromRail(selectBot)), owns: (id) => bots.some((bot) => bot.id === id) }}><main className="workspace-main">
        {narrowPane.pane === "content" && <button type="button" className="workspace-narrow-back" onClick={narrowPane.showList}><CaretLeft size={14} weight="bold" aria-hidden="true" />列表</button>}
        {loadError && <div className="workspace-load-error">{loadError.message}</div>}
        {retroOpen ? <Suspense fallback={null}><RetroView projects={projects} currentProjectId={single || botId ? null : projectId} tasks={tasks} onOpenTask={selectTaskById} onSettings={() => openSettings("defaults", "retro")} notify={notify} /></Suspense> : assistantOpen ? <AssistantView project={currentProject} projects={projects} onTask={(task) => { updateTask(task); selectTask(task); }} onSettings={openSettings} onExit={closeAssistant} /> : chatOpen && currentProject ? <ChatView key={currentProject.id} project={currentProject} onTask={selectTask} onExit={() => setChatOpen(false)} /> : composer && currentProject ? composerPanel(currentProject) : remoteSelection ? (
          <RemoteTaskDetail
            archive={remoteSelection.task}
            target={remoteSelection.target}
            returns={remoteReturns}
            notify={notify}
            onLocalOwnership={openLocalOwnership}
          />
        ) : selectedFullTask?.mode === "team" ? (
          <TeamView task={selectedFullTask} allTasks={tasks} onTaskUpdate={updateTask} onTaskDeleted={deleteTask} onSelectTask={selectTask} initialReviewOpen={reviewTaskId === selectedFullTask.id} onReviewOpenChange={(open) => setReviewTaskId(open ? selectedFullTask.id : null)} notify={notify} />
        ) : selectedFullTask?.mode === "duet" ? (
          <DuetView task={selectedFullTask} allTasks={tasks} onTaskUpdated={updateTask} onTaskCreated={updateTask} onTaskDeleted={deleteTask} onSelectTask={selectTask} notify={notify} />
        ) : selectedFullTask ? (
          <TaskDetail task={selectedFullTask} allTasks={tasks} tasksReady={tasksReady} onTaskUpdate={updateTask} onTasksSynced={applyTaskSnapshots} onDeleted={deleteTask} onOpenTask={selectTaskById} onHandoff={setHandoffTarget} onForkTask={(draft) => openComposer(draft)} initialReviewOpen={reviewTaskId === selectedFullTask.id} onReviewOpenChange={(open) => setReviewTaskId(open ? selectedFullTask.id : null)} notify={notify} />
        ) : botId && !selectedTask ? botWorkspace.main : currentProject && !selectedTask ? composerPanel(currentProject, {
          title: taskMode ? TASK_MODE_LABEL : currentProject.name,
          detail: taskMode ? `新建到 ${currentProject.name}` : undefined,
          // 单栏的列表是全部项目，标题行上是项目选择，那个数说不清是谁的，不写。
          count: single ? undefined : `${activeTaskCount} 项${taskMode ? "还没落地" : "任务"}`,
          onExpand: () => openComposer(),
          below: <HomeTodo rows={homeRows} all={tasks} onOpen={(task) => toContent(selectTask)(task)} />,
        }) : <><header className="workspace-app-bar"><span className="workspace-app-title">{taskMode ? TASK_MODE_LABEL : currentProject?.name ?? "Navi"}</span></header><div className="workspace-columns"><section className="workspace-primary" aria-label="主工作区"><TaskPlaceholder project={currentProject} task={selectedTask} onCreateProject={() => setCreateDialog({ kind: "project", reason: null })} /></section></div></>}
      </main></OpenBotContext.Provider></TaskContentShown.Provider>
    </div>{terminalDock}{statusBar}</div>{overlays}</>
  );
}
