import { mkdtemp, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { ChatMember, ChatTraceEvent } from "@navi/shared/chat";
import { isVisibleExecutionEvent } from "@navi/shared/native-work";
import { expandHome } from "../git.js";
import { resolveExecutorFor } from "../executors/index.js";
import { dispatchRejection, executorOwnerScope } from "../auth/dispatch-gate.js";
import { runEnvForOwner } from "../auth/run-env.js";
import { canSeeProject } from "../auth/visibility.js";
import { ANONYMOUS_ACTOR, SINGLE_ACTOR, type Actor } from "../auth/context.js";
import { db } from "../db/index.js";
import { agents, projects, users, tasks } from "../db/schema.js";
import { taskFileRoot } from "../file-browser.js";
import { withoutTurnIdentity } from "../turn-identity.js";
import { registerShutdownCleanup } from "../shutdown-resources.js";
import { waitServiceThaw } from "../runtime-handover-state.js";

export interface ChatInvocation {
  text: string;
  /** 侧聊在「已有正文、但这一轮没能干净收尾」时的说明（超长截断、中途报错、非零退出）。 */
  degraded?: string;
}

/** 执行过程的去处：调用方给一个接收器，invoke 按事件发生顺序逐步回调。 */
type ChatTraceSink = { onTrace?: (event: ChatTraceEvent) => void };

/**
 * 这次调用是**给谁跑的**：侧聊本身（跑在主任务的工作目录里）、侧聊历史的后台摘要、回传授权核验（后两样跑在临时目录、
 * 不许用工具）。purpose 与它的附属字段是一组的（side 必须带 taskId），所以写成可判别联合——写错组合直接编译不过。
 */
export type ChatInvokeOptions =
  | (ChatTraceSink & { purpose: "summary" | "side-authorization" })
  | (ChatTraceSink & { purpose: "side"; taskId: string });

/** 不许用工具的调用（摘要、核验）用了工具：结果不采用。 */
export class ChatToolUseError extends Error {
  constructor(what: string) {
    super(`${what}使用了工具，结果未采用。`);
    this.name = "ChatToolUseError";
  }
}

export async function invokeChat(member: ChatMember, owner: string | null, prompt: string, signal: AbortSignal, projectId: string, options: ChatInvokeOptions): Promise<ChatInvocation> {
  signal.throwIfAborted();
  const purpose = options.purpose;
  const onTrace = options.onTrace;
  const scope = await executorOwnerScope(owner);
  const project = (await db.select().from(projects).where(eq(projects.id, projectId))).at(0);
  const user = owner ? (await db.select().from(users).where(eq(users.id, owner))).at(0) : undefined;
  const actor: Actor = scope.owner === undefined ? SINGLE_ACTOR : user
    ? { kind: "user", userId: user.id, role: user.role as Actor["role"], name: user.name }
    : ANONYMOUS_ACTOR;
  if (!project || !await canSeeProject(actor, projectId)) throw new Error("侧聊所在的项目不存在或你已失去访问权限。");
  if (member.executorId) {
    const profile = (await db.select().from(agents).where(eq(agents.id, member.executorId))).at(0);
    if (!profile || profile.type !== member.agentType || (scope.owner !== undefined && profile.ownerUserId !== scope.owner)) {
      throw new Error("所选执行器已被删除或不再可用，请在侧聊里重新选择。");
    }
  }
  const rejection = await dispatchRejection({ agentType: member.agentType, executorId: member.executorId, ...scope });
  if (rejection) throw new Error(rejection);
  const executor = await resolveExecutorFor({ type: member.agentType, executorId: member.executorId, model: member.model, reasoningEffort: member.reasoningEffort, ...scope });
  const env = await runEnvForOwner(owner, executor.type);
  signal.throwIfAborted();
  let sideCwd: string | undefined;
  if (options.purpose === "side") {
    const parent = (await db.select().from(tasks).where(eq(tasks.id, options.taskId))).at(0);
    if (!parent || parent.projectId !== projectId) throw new Error("侧聊的主任务已不可访问。");
    sideCwd = (await taskFileRoot(parent.id))?.path;
  }
  const temporary = purpose !== "side" || (!sideCwd && !project.repoPath.trim());
  // repoPath 按用户写的原样存（`~/code/x` 保持可读、可搬机器），所以每个消费点都得自己展开。
  const cwd = temporary ? await mkdtemp(join(tmpdir(), "navi-chat-")) : sideCwd ?? expandHome(project.repoPath);
  if (!temporary && !await stat(cwd).then((entry) => entry.isDirectory()).catch(() => false)) {
    throw new Error(`主任务的工作目录不存在：${project.repoPath}。请在项目设置里改成这台机器上真实存在的目录，再重试。`);
  }
  let handle: ReturnType<typeof executor.run> | undefined;
  let releaseShutdown: (() => void) | undefined;
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => { settle = resolve; });
  const abort = () => handle?.kill();
  try {
    // 服务冻着（准备重启，见 restart-freeze.ts）就先不拉起：等完到登记 shutdown 资源之间没有 await。
    await waitServiceThaw(() => signal.aborted);
    signal.throwIfAborted();
    handle = executor.run({
      cwd,
      prompt,
      extraArgs: purpose === "side-authorization" && executor.type === "claude"
        ? ["--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands", "--no-chrome"] : undefined,
      env: withoutTurnIdentity({ ...env }),
    });
    signal.addEventListener("abort", abort, { once: true });
    // 编号是这一次执行的，不是侧聊的：同一场侧聊前台回复、后台摘要可以同时跑，前一份结束后一份接上也不是同一份；
    // 重启确认按编号比「多出了谁」（restart-freeze.ts）。
    const run = randomUUID();
    // 关服排空时停掉并等下面的 finally 收完尾（kill + cleanup，shutdown-resources.ts）；exit 那一下兜底。
    releaseShutdown = registerShutdownCleanup(
      () => [{ kind: "chat", id: run, label: `侧聊执行 ${member.agentType}`, projectId }], abort,
      async () => { abort(); await settled; },
    );
    const consume = async () => {
      let text = "";
      let exitStatus: number | undefined;
      let degraded: string | undefined;
      // 侧聊按主会话的标准收尾：**已经拿到的正文一律不丢**。它跑在主任务的工作目录里，一轮
      // 往往是十几次工具调用换来的调研结论，而下面这三种情况（输出超长、中途报错、非零退出）
      // 都发生在正文已经产出之后——抛错等于把结论连同十几次工具调用一起扔掉，用户只剩一句
      // 「请重试」。所以有正文就返回正文，把发生了什么写进 degraded 随正文展示；确实一个字
      // 都没拿到时才照旧抛错（那时没有任何可展示的东西，报错反而是唯一有信息量的结果）。
      // 摘要/核验不走这条：摘要要么整份可用要么作废、核验是安全判定，半截结果对它们没有意义。
      const lenient = purpose === "side";
      const limit = lenient ? 200000 : 32000;
      for await (const event of handle!.events) {
        // 执行过程按发生顺序记一行，位置在各道闸**之前**：被闸拦下的那一步也要留在记录里，
        // 否则用户只看到「回复被中止」，看不出是撞在哪一步上。子智能体的内部事件不记
        // （isVisibleExecutionEvent），跟主会话同一把尺子。
        if (event.kind === "tool" && isVisibleExecutionEvent(event)) onTrace?.({ kind: "tool", label: event.name, detail: event.detail });
        else if (event.kind === "thinking") onTrace?.({ kind: "thinking", label: "思考过程", detail: event.text });
        // level:"notice" 不是故障,是过程里的一句提示(上游在重试、还在等回话):同样记一行,
        // 但记成「提示」—— 它排在执行过程里它发生的位置,不把这次回复标成出错。
        else if (event.kind === "error") onTrace?.(event.level === "notice"
          ? { kind: "notice", label: "提示", detail: event.message }
          : { kind: "error", label: event.message });
        if (event.kind === "tool" && purpose === "side-authorization") throw new ChatToolUseError("回传授权核验");
        if (event.kind === "tool" && purpose === "summary") throw new ChatToolUseError("后台摘要");
        // 侧聊本身不限工具（用户 2026-09-15 指定）：它跑在主任务自己的工作目录里，用户在侧栏
        // 让它「去核查一下」时就是要它跑命令、必要时动手改。任务结算类写入另有一道：侧聊的 env
        // 不带 NAVI_TURN_TOKEN，complete_task 一类 MCP 写入在服务端就会被拒。
        signal.throwIfAborted();
        if (event.kind === "text") text += event.text;
        if (text.length > limit) {
          if (!lenient) throw new Error("输出过长，已中止。");
          // 到顶就地收工：截断后跳出，finally 里的 kill 停掉进程。继续接收只会让它一直写下去，
          // 而超出上限的部分本来也不会展示。
          text = text.slice(0, limit);
          degraded = `⚠️ 输出超过 ${limit} 字，已截断，后面的内容没有保留。`;
          break;
        }
        if (event.kind === "error" && event.level !== "notice") {
          if (!lenient || !text.trim()) throw new Error(event.message);
          degraded = `⚠️ 智能体中途报错：${event.message.slice(0, 200)}。上面是报错前已经产出的内容。`;
          break;
        }
        if (event.kind === "done") exitStatus = event.exitStatus;
      }
      if (exitStatus !== 0 && !degraded) {
        const reason = `智能体未正常结束（${exitStatus ?? "无退出状态"}），请重试。`;
        if (!lenient || !text.trim()) throw new Error(reason);
        degraded = `⚠️ 智能体未正常结束（${exitStatus ?? "无退出状态"}）。上面是它退出前已经产出的内容。`;
      }
      return { text, degraded };
    };
    return await consume();
  } finally {
    signal.removeEventListener("abort", abort);
    try {
      handle?.kill();
      await handle?.cleanup?.();
    } finally {
      // 收完尾才撤关服那份责任：撤得早，这一下和退出之间就没人管它了。
      releaseShutdown?.();
      settle();
      if (temporary) await rm(cwd, { recursive: true, force: true });
    }
  }
}
