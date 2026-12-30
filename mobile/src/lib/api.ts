// REST client — the single-task subset of the navi web api (web/src/api.ts),
// re-pointed at a configurable base URL. RN's fetch is a native client (no
// browser CORS), so it talks straight to the backend over Tailscale.
import { Platform } from "react-native";
import type {
  AppSettings,
  ArchiveCleanupReport,
  ProjectView,
  Task,
  TaskListItem,
  Session,
  SessionNotice,
  AgentExecutorProfile,
  AgentType,
  Schedule,
  ScheduledMessage,
  SkillList,
  Group,
  GroupMode,
  DuetSpeaker,
  GateName,
  LlmProvider,
  LlmProtocol,
  TaskWorkspaceLeftover,
  TaskWorkspaceDiscardResult,
  TaskReviewInfo,
  FreeWorkflowState,
} from "@navi/shared";
import { withHubMachine, type HubMachineView } from "@navi/shared/hub";
import type { AuthState, PairClaim, PairTicket, RemoteAccessView } from "@navi/shared/multiuser";
import type { CliModelCatalog } from "@navi/shared/cli-presets";
import type { ProjectBranches } from "@navi/shared/task-branch";
import { normalizeMonitorDto } from "@navi/shared/monitor";
import type { TaskMonitor } from "@navi/shared/monitor";
import { getApiKey, getBaseURL } from "./config";
import { currentMachine } from "./currentMachine";
import { answerWithin, createCall, failure, type CallDeps } from "./request";
import { reviewFilePath, reviewReads, type ReviewReads, type ShownReviewRound } from "./reviewRounds";
import { useStore } from "./store";

// 删除任务的返回:`leftover` 是清理之后**仍然剩下**的 worktree/分支(没勾选、或勾
// 了但 git 拒绝),`cleanup` 是本次清理的逐项结果(没勾选时为 null)。
export type DeleteTaskResult = {
  deleted: true;
  leftover: TaskWorkspaceLeftover | null;
  cleanup: TaskWorkspaceDiscardResult | null;
};

export type DetectedAgent = {
  type: AgentType;
  bin: string;
  available: boolean;
  path: string | null;
  version: string | null;
  resident: boolean;
};

export type CuaProcess = {
  pid: number;
  ppid: number;
  command: string;
};

export type CuaResidualStatus = {
  scopeId: string;
  scopeType: "task" | "team";
  checkedAt: string;
  detected: boolean;
  servicePath: string;
  processes: CuaProcess[];
  message: string;
  sideEffect: string;
};

export type TeamCuaStatus = {
  taskId: string;
  current: CuaResidualStatus;
  last: CuaResidualStatus | null;
};

export type TeamCuaKillResult = {
  killed: CuaProcess[];
  before: CuaProcess[];
  after: CuaProcess[];
  status: CuaResidualStatus;
  warning: string;
};

export type DuetTranscriptTurn = {
  stop?: string; // 合稿轮的停止原因;consensus 之外都是未共识的决策文档
  type?: undefined;
  round: number;
  speaker: DuetSpeaker;
  text: string;
  raised?: boolean;
  agrees?: boolean;
  conclusion?: string;
  error?: string;
  at?: string;
  target?: "A" | "B";
};

export type DuetTranscriptGate = {
  type: "duet.gate";
  taskId: string;
  gate: GateName;
  open: boolean;
  /** 这场讨论第几次开门(老记录没有)。 */
  version?: number;
  consensus?: boolean;
  conclusionA?: string | null;
  conclusionB?: string | null;
};

export type DuetTranscriptEntry = DuetTranscriptTurn | DuetTranscriptGate;

/** 配对时报给电脑那边的名字：机主靠它认出「就是我手上这台」。网页导出版不报，让服务端按浏览器认。 */
const DEVICE_NAME =
  Platform.OS === "ios" ? "iPhone · Navi app" : Platform.OS === "android" ? "Android · Navi app" : undefined;

function base(): string {
  const b = getBaseURL();
  if (!b) throw new Error("未配置后端地址");
  return b;
}

export { ApiError } from "./request";

// 凭证只走 Authorization 头。不让系统的 cookie 罐参与：配对时服务端也会发一个 cookie，留着它，探地址时就分不清
// 「这台不用凭证」和「认的是罐子里那个」，断开以后也还进得去。网页导出版跑在 Navi 自己的页面里，照旧用页面的登录。
const NO_COOKIES: RequestInit = Platform.OS === "web" ? {} : { credentials: "omit" };

// 等回音最多这么久。关掉 Tailscale 之后连接会一直挂着，不设就要一分钟才说得出「连不上」。
const PROBE_TIMEOUT_MS = 6_000;
const PULL_TIMEOUT_MS = 12_000;
// 有了回音以后，正文最多再读这么久：长会话有好几 MB。
const BODY_TIMEOUT_MS = 60_000;

// 保存之前用的几条：地址显式传，还不属于任何连接。失败的消息同样取服务端写好的那句。
const knockOn = (url: string, path: string, init?: RequestInit) =>
  answerWithin(PROBE_TIMEOUT_MS, PROBE_TIMEOUT_MS, (signal) => fetch(`${url.replace(/\/+$/, "")}/api${path}`, { ...NO_COOKIES, ...init, signal }))
    .then(async (r) => {
      const text = await r.text();
      if (!r.ok) throw failure(r.status, text);
      return JSON.parse(text);
    });
const post = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** 配了 key 就每请求带上:多人模式是个人 key,自用模式是配对时发给这台手机的凭证(或访问密钥)。 */
const authHeader = (): Record<string, string> => {
  const key = getApiKey();
  return key ? { authorization: `Bearer ${key}` } : {};
};

// 走当前连接的请求只有这一个出口，读完整个正文、核对过连接还是这一代才交付（request.ts）。
const deps: CallDeps = {
  // 只给读设时限：写的那几条（跑、归档、删）可能真要这么久，掐断了反而不知道做没做成。
  fetch: (url, init) => init.method && init.method !== "GET"
    ? fetch(url, { ...NO_COOKIES, ...init })
    : answerWithin(PULL_TIMEOUT_MS, BODY_TIMEOUT_MS, (signal) => fetch(url, { ...NO_COOKIES, ...init, signal })),
  base,
  authHeader,
  machineId: currentMachine.requestId,
  machineName: currentMachine.spokenName,
  onHubOffline: (offline) => useStore.getState().setHubOffline(offline),
  onMachineProblem: currentMachine.problem,
};
const call = createCall(deps);
// 问 Hub 自己的（名下有哪几台）：不落到哪一台上，还没选好也能问。
const askHub = createCall({ ...deps, machineId: () => null });

export const api = {
  /** 经 Hub 时这个账号名下的电脑，先绑的在前。 */
  hubMachines: (): Promise<HubMachineView[]> => askHub("/hub/machines"),

  settings: (): Promise<AppSettings> => call("/settings"),
  patchSettings: (patch: Partial<AppSettings>): Promise<AppSettings> =>
    call("/settings", { method: "PATCH", body: JSON.stringify(patch) }),

  // 身份探针 —— 连接页在保存之前用它问「这台是什么、要不要登录」和验 key。/api/auth/state 免鉴权。
  authState: (url: string, key: string): Promise<AuthState> =>
    knockOn(url, "/auth/state", key ? { headers: { authorization: `Bearer ${key}` } } : {}),

  // 自用模式的设备配对，同样发生在保存之前：递一张申请、等机主在电脑上点「允许」再来领凭证；
  // 或者扫了电脑上的二维码，拿里面那个一次性的码直接换。
  pairOpen: (url: string): Promise<PairTicket> => knockOn(url, "/auth/pair", post({ name: DEVICE_NAME })),
  pairClaim: (url: string, ticket: { id: string; secret: string }): Promise<PairClaim> =>
    knockOn(url, "/auth/pair/claim", post({ id: ticket.id, secret: ticket.secret })),
  pairRedeem: (url: string, code: string): Promise<{ token: string }> =>
    knockOn(url, "/auth/pair/redeem", post({ code, name: DEVICE_NAME })),

  /** 从电脑的设备名册里退出：断开以后，这台手机的凭证当场作废。只有配对进来的那种才在名册里。 */
  leave: async (): Promise<void> => {
    const { devices } = await call<RemoteAccessView>("/remote-access");
    const me = devices.find((device) => device.current);
    if (me) await call(`/remote-access/devices/${encodeURIComponent(me.id)}`, { method: "DELETE" });
  },

  // 同一条端点的「已经连上了」版本:用存好的地址和 key 问「我是谁、我的目录在哪」。
  // 新建项目那一屏靠它决定路径框要不要锁前缀(多人模式下服务端只收我目录里的路径)。
  me: (): Promise<AuthState> => call("/auth/state"),

  projects: (): Promise<ProjectView[]> => call("/projects"),
  updateProject: (projectId: string, patch: Partial<Pick<ProjectView, "useWorktreeDefault">>): Promise<ProjectView> =>
    call(`/projects/${encodeURIComponent(projectId)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  createProject: (b: { name: string; repoPath?: string }): Promise<ProjectView> =>
    call("/projects", { method: "POST", body: JSON.stringify(b) }),

  // 列表不带正文（shared 的 TaskListItem）；正文由 task(id) 单取。
  tasks: (): Promise<TaskListItem[]> => call("/tasks"),
  task: (id: string): Promise<Task> => call(`/tasks/${id}`),
  createTask: (t: Partial<Task> & { projectId: string; title: string }): Promise<Task> =>
    call("/tasks", { method: "POST", body: JSON.stringify(t) }),
  patchTask: (id: string, patch: Partial<Task>): Promise<Task> =>
    call(`/tasks/${id}`, {
      method: "PATCH",
      headers: { "x-ash-user-action": "1" },
      body: JSON.stringify(patch),
    }),
  // 删除任务。cleanup 里勾了什么就一起删什么(worktree 目录 / 分支);force 是看过
  // 第一次失败之后的再来一次(--force / -D)。
  deleteTask: (
    id: string,
    cleanup?: { worktree?: boolean; branch?: boolean; force?: boolean },
  ): Promise<DeleteTaskResult> => {
    const q = new URLSearchParams();
    if (cleanup?.worktree) q.set("worktree", "1");
    if (cleanup?.branch) q.set("branch", "1");
    if (cleanup?.force) q.set("force", "1");
    const qs = q.toString();
    return call(`/tasks/${id}${qs ? `?${qs}` : ""}`, { method: "DELETE" });
  },
  // 删除前先问「这个任务还留着 worktree/分支吗」,有才提示要不要一起删。
  taskWorkspace: (id: string): Promise<TaskWorkspaceLeftover> => call(`/tasks/${id}/workspace`),
  // 历轮审查与证据截图(带鉴权头的 <Image> source)。自由工作流的审查另有一份；别的任务去问那一份会被回绝。
  // 各读各的：一处没读成，另一处的照样给出去。
  taskReviews: async (id: string, free: boolean): Promise<ReviewReads> => {
    const [old, runs] = await Promise.allSettled([
      call<TaskReviewInfo>(`/tasks/${id}/review`),
      free ? call<FreeWorkflowState>(`/tasks/${id}/free-workflow`) : null,
    ]);
    return reviewReads(old, runs);
  },
  taskReviewFileUrl: (id: string, of: ShownReviewRound, name: string): string =>
    withHubMachine(
      `${base()}/api/tasks/${encodeURIComponent(id)}/${reviewFilePath(of, name)}`,
      useStore.getState().machine?.id ?? null,
    ),
  // 截图走 <Image>，绕过了上面的 call()，所以鉴权头和电脑编号得在这儿补一次 —— 别让调用点各自
  // 再拼一份 Bearer，那是 api key 逻辑的第二个副本。
  taskReviewFileSource: (id: string, of: ShownReviewRound, name: string): { uri: string; headers?: Record<string, string> } => ({
    uri: api.taskReviewFileUrl(id, of, name),
    headers: authHeader(),
  }),
  // Local + remote branches and current HEAD for the new-task form's base picker.
  projectBranches: (id: string): Promise<ProjectBranches> =>
    call(`/projects/${id}/branches`),
  // 刷新远端分支（fetch --prune 全部远端），跟桌面端侧栏分支胶囊的「更新」是同一个接口。
  projectGitFetch: (id: string): Promise<{ ok: boolean; message: string }> =>
    call(`/projects/${id}/git/fetch`, { method: "POST", body: JSON.stringify({ remote: null }) }),
  // 清理某个任务残留的 worktree 目录 / 分支(任务行这时通常已经删了,所以挂在 project 上)。
  discardTaskWorkspace: (
    projectId: string,
    body: { taskId: string; worktree?: boolean; branch?: boolean; force?: boolean },
  ): Promise<TaskWorkspaceDiscardResult> =>
    call(`/projects/${projectId}/workspaces/discard`, { method: "POST", body: JSON.stringify(body) }),
  // 归档/取消归档:server 仅允许归档 done/failed/canceled(canArchive),归档态只读(拒编辑/运行/回复)。
  // 归档还会按全局设置 archiveClean 顺手收掉 worktree/分支,所以回的是「任务 + 这次清理
  // 删了什么」;取回时对称地回一句工作区实情(目录可能已经不在了)。
  archiveTask: (id: string): Promise<{ task: Task; cleanup: ArchiveCleanupReport | null }> =>
    call(`/tasks/${id}/archive`, { method: "POST" }),
  unarchiveTask: (id: string): Promise<{ task: Task; restoreNote: string | null }> =>
    call(`/tasks/${id}/unarchive`, { method: "POST" }),

  runTask: (id: string): Promise<unknown> => call(`/tasks/${id}/run`, { method: "POST" }),
  stopTask: (id: string): Promise<unknown> => call(`/tasks/${id}/stop`, { method: "POST" }),
  retryTask: (id: string): Promise<unknown> => call(`/tasks/${id}/retry`, { method: "POST" }),
  // reply 带 sendAt 时后端返回 202 { scheduled, message }（排成待发）；否则 { started }。
  replyTask: (
    id: string,
    text: string,
    opts?: { agent?: AgentType; sendAt?: string },
  ): Promise<{ started?: boolean; scheduled?: boolean; message?: ScheduledMessage; command?: boolean; text?: string; recorded?: boolean }> =>
    call(`/tasks/${id}/reply`, { method: "POST", body: JSON.stringify({ text, ...opts }) }),
  // ask_question 的专用答复通道：清空待答问题并恢复同一个 CLI 会话。
  // questionOccurrence = 答的是哪一次提问；老电脑不说，就不带。
  answer: (id: string, answer: string, questionOccurrence?: string): Promise<{ answered: true; resumed: true }> =>
    call(`/tasks/${id}/answer`, { method: "POST", body: JSON.stringify({ answer, questionOccurrence }) }),
  // 团队停止会杀掉调度台常驻进程，并暂停它拥有的内部组；恢复沿用 runGroup。
  teamHalt: (id: string): Promise<{ halted: true }> =>
    call(`/tasks/${id}/team/halt`, { method: "POST" }),
  teamCuaStatus: (id: string): Promise<TeamCuaStatus> =>
    call(`/tasks/${id}/team/cua-status`),
  killTeamCua: (id: string): Promise<TeamCuaKillResult> =>
    call(`/tasks/${id}/team/kill-cua`, { method: "POST" }),

  // —— 定时（启动时机 once/cron，挂在 task 上）——
  schedule: (taskId: string): Promise<Schedule | null> => call(`/tasks/${taskId}/schedule`),
  setSchedule: (
    taskId: string,
    s: { kind: "once" | "cron"; at?: string | null; cron?: string | null },
  ): Promise<Schedule> =>
    call(`/tasks/${taskId}/schedule`, { method: "PUT", body: JSON.stringify(s) }),
  clearSchedule: (taskId: string): Promise<unknown> =>
    call(`/tasks/${taskId}/schedule`, { method: "DELETE" }),

  // —— 定时发送（约定时间投递一条回复；到点由调度器认领）——
  scheduledMessages: (taskId: string): Promise<ScheduledMessage[]> =>
    call(`/tasks/${taskId}/scheduled-messages`),
  cancelScheduledMessage: (mid: string): Promise<unknown> =>
    call(`/scheduled-messages/${mid}`, { method: "DELETE" }),

  // —— 哨兵（挂在任务上的长跑命令，stdout 每一行唤醒任务一次）——
  // 手机上只看和停：起哨兵是 agent 在回合里做的事，没有手动起的入口。
  // 旧后端的 DTO 没有 kind,能力判据会把本来能停的卡画成只读 —— 入口补齐(见 normalizeMonitorDto)。
  taskMonitors: (taskId: string): Promise<TaskMonitor[]> =>
    call(`/tasks/${taskId}/monitors`).then((rows: TaskMonitor[]) => rows.map(normalizeMonitorDto)),
  stopMonitor: (monitorId: string, reason?: string): Promise<{ monitor: TaskMonitor | null }> =>
    call(`/monitors/${monitorId}/stop`, { method: "POST", body: JSON.stringify({ reason }) })
      .then((r: { monitor: TaskMonitor | null }) => ({ monitor: r.monitor ? normalizeMonitorDto(r.monitor) : null })),

  sessions: (taskId: string): Promise<Session[]> => call(`/tasks/${taskId}/sessions`),
  // 读的是正文，非 2xx 的那段报错不能当成会话内容贴出来。
  sessionOutput: (id: string): Promise<string> =>
    call(`/sessions/${id}/output`, undefined, "text"),
  // 过程提示(上游在重试、还在等回话)。它们的正本在 trace 里,手机端读不动整份 trace,
  // 所以走这个窄出口 —— 理由见 shared 的 SessionNotice。
  sessionNotices: (id: string): Promise<SessionNotice[]> => call(`/sessions/${id}/notices`),
  duetTranscript: (taskId: string): Promise<DuetTranscriptEntry[]> => call(`/tasks/${taskId}/duet`),

  // —— 分组(并行/串行批次):列表/增删改 + 整组运行/暂停。group 无 archived,删除只解绑成员。
  groups: (projectId?: string): Promise<Group[]> =>
    call(`/groups${projectId ? `?projectId=${projectId}` : ""}`),
  // 普通 groups 列表刻意过滤团队内部组；团队详情必须按 ownerTaskId 单独拉取，
  // 才能可靠读取 paused 并提供「恢复全组」。
  groupsByOwnerTask: (ownerTaskId: string): Promise<Group[]> =>
    call(`/groups?ownerTaskId=${encodeURIComponent(ownerTaskId)}`),
  createGroup: (b: { name: string; mode?: GroupMode; projectId: string }): Promise<Group> =>
    call("/groups", { method: "POST", body: JSON.stringify(b) }),
  patchGroup: (id: string, patch: Partial<Pick<Group, "name" | "mode">>): Promise<Group> =>
    call(`/groups/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteGroup: (id: string): Promise<unknown> => call(`/groups/${id}`, { method: "DELETE" }),
  runGroup: (id: string): Promise<unknown> => call(`/groups/${id}/run`, { method: "POST" }),
  pauseGroup: (id: string): Promise<Group> => call(`/groups/${id}/pause`, { method: "POST" }),

  agents: (): Promise<AgentExecutorProfile[]> => call("/agents"),
  detectAgents: (): Promise<DetectedAgent[]> => call("/agents/detect"),
  // 这个 CLI 现在有哪些模型:server 会去问 CLI 自己(`grok models` 之类)并缓存,
  // 问不到就返回内置快照。手机端只读不刷新 —— 强制刷新是桌面端选择器上的动作,
  // 这里跟着 server 的缓存走就够(它本来就会过期重探)。
  cliModels: (type: AgentType): Promise<CliModelCatalog[]> =>
    call(`/agents/models?type=${encodeURIComponent(type)}`),

  // 某个执行器在某个项目下已装的 `/技能`。手机只拿来做补全:选中一条就是把
  // `/名字` 写进输入框，原文保留；server 运行前会注入对应 SKILL.md。
  skills: (query: {
    agentType: string;
    projectId?: string;
  }): Promise<SkillList> => {
    const params = new URLSearchParams({ agentType: query.agentType });
    if (query.projectId) params.set("projectId", query.projectId);
    return call(`/skills?${params.toString()}`);
  },

  llmProviders: (): Promise<LlmProvider[]> => call("/llm-providers"),
  probeModels: (body: {
    protocol: LlmProtocol;
    baseUrl: string;
    id?: string;
  }): Promise<{ models: string[] }> =>
    call("/llm-providers/models", { method: "POST", body: JSON.stringify(body) }),
};
