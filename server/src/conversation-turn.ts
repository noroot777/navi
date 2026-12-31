import type { AgentType, SessionRole } from "@navi/shared";
import type { MonitorWakeData } from "@navi/shared/monitor-wake";
import type { BotScheduleTrigger } from "@navi/shared/bot-schedule";
import type { RecordIdentity } from "@navi/shared/session-output";
import type { SystemResume } from "@navi/shared/system-resume";
import { bus } from "./bus.js";
import { SYS_MARKER } from "./run-prompts.js";
import { writeTurn } from "./transcript.js";

export type UserTurnOrigin = { bySystem?: boolean; monitorWake?: MonitorWakeData; botSchedule?: BotScheduleTrigger };

/**
 * 这一句是不是**哨兵唤醒**。跟下面落转录的条件是同一份:回合记录上那一位
 * (`session_turns.monitor_wake`)和历史回填都按转录里的这一位认,两边口径不许漂。
 */
export const isMonitorWakeTurn = (origin: UserTurnOrigin): boolean => !!(origin.bySystem && origin.monitorWake);

/** Bot 的定时送来的一句（bot/schedules.ts）：只认系统代写的回合，真人打的字不会带它。 */
const botScheduleTurn = (origin: UserTurnOrigin): boolean => !!(origin.bySystem && origin.botSchedule);

type UserTurnInput = UserTurnOrigin & {
  taskId: string;
  sessionId: string;
  role: SessionRole;
  agentType: AgentType;
  out: NodeJS.WritableStream;
  text: string;
  at: string;
  /** 调用方给这一句的投递凭据（ContinueTaskOptions.deliveryKey），落盘供事后核对。 */
  eventKey?: string;
  /** 这一句承载的问答答复（ContinueTaskOptions.answerIds）：删除与问答卡按它认记录。 */
  answerIds?: readonly string[];
  /** 页面发这一句时给的凭据（ContinueTaskOptions.clientKey）：页面先画出来的那份凭它认回这一条。 */
  clientKey?: string;
  /** 合进这一句的待发送消息各自带的凭据（ContinueTaskOptions.clientKeys）：发话的一方凭它认回自己那一句。 */
  clientKeys?: readonly string[];
};

export function recordUserConversationTurn(input: UserTurnInput): void {
  writeUserConversationTurn(input).announce();
}

/** 只写进正文，实时事件等调用方说了再播（`announce`）：写盘跟着一笔还没提交的决定走时，没提交就不能让页面先看见它。 */
export function writeUserConversationTurn(input: UserTurnInput): { identity: RecordIdentity | null; announce: () => void } {
  const answerIds = input.answerIds?.length ? { answerIds: [...input.answerIds] } : {};
  const clientKey = input.clientKey ? { clientKey: input.clientKey } : {};
  // 只落盘、不随事件出门：页面认回自己那一句用的是 clientKey，这一位是给发话的另一方（飞书）事后认的。
  const clientKeys = input.clientKeys?.length ? { clientKeys: [...input.clientKeys] } : {};
  const identity = writeTurn(input.out, {
    t: "user",
    agent: input.agentType,
    text: input.text,
    ...(input.bySystem ? { by: "system" as const } : {}),
    ...(input.eventKey ? { eventKey: input.eventKey } : {}),
    ...answerIds,
    ...clientKey,
    ...clientKeys,
    ...(isMonitorWakeTurn(input) ? { monitorWake: input.monitorWake } : {}),
    ...(botScheduleTurn(input) ? { botSchedule: input.botSchedule } : {}),
  }, input.at);
  const announce = () => bus.publish({
    type: "conversation.turn",
    taskId: input.taskId,
    sessionId: input.sessionId,
    role: input.role,
    agentType: input.agentType,
    text: input.text,
    at: input.at,
    ...(input.bySystem ? { bySystem: true as const } : {}),
    ...(isMonitorWakeTurn(input) ? { monitorWake: input.monitorWake } : {}),
    ...(botScheduleTurn(input) ? { botSchedule: input.botSchedule } : {}),
    ...answerIds,
    ...clientKey,
    ...identity,
  });
  return { identity, announce };
}

/**
 * 后端起的续跑（`continueTask` 带 `system`）：一条〔系统〕记录（独立一颗，不是「你 →」），
 * 落盘（刷新后重建）和直播事件各一份，都带着**是谁让它接着跑的**（resume）。原文不变：
 * 审查段的起止、刷新时去重都还认这句原文。
 */
export function recordSystemResumeTurn(input: {
  taskId: string;
  sessionId: string;
  role: SessionRole;
  agentType: AgentType;
  out: NodeJS.WritableStream;
  at: string;
  resume: SystemResume;
}): void {
  const identity = writeTurn(input.out, { t: "system", agent: input.agentType, text: SYS_MARKER, resume: input.resume }, input.at);
  bus.publish({
    type: "agent.event", taskId: input.taskId, sessionId: input.sessionId, role: input.role, agentType: input.agentType,
    ...identity,
    event: { kind: "system", text: SYS_MARKER, at: input.at, resume: input.resume },
  });
}
