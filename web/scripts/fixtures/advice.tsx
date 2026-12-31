// 顾问：会话里那颗气泡、左侧抽屉里的全文、回复框顶上那几个选项、推翻、请它看方向。
//
// 接法照任务页（TaskDetail）：同一份审查状态喂给会话、裁定那一行和 useAdviceDock；接口由测试那一侧接住、
// 记下来，交回的状态就用页面上这一份。一页只摆一份，`?stage=` 挑哪一份——窄屏那几条量的就是整页宽度。
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Session, Task } from "@navi/shared";
import type { QuestionRecord } from "@navi/shared/questions";
import type { AdviceQuestion, ReviewAdvice } from "@navi/shared/review-advice";
import { LeftDrawerProvider, useLeftDrawerHost } from "../../src/components/LeftDrawer.tsx";
import { adviceBubbleActions } from "../../src/free-workflow/adviceBubbleActions.ts";
import { useAdviceDock } from "../../src/free-workflow/AdviceDock.tsx";
import { adviceDrawerEntry } from "../../src/free-workflow/AdviceRecord.tsx";
import { DraftProvider } from "../../src/lib/DraftStore.tsx";
import type { FreeWorkflowApiState } from "../../src/lib/api.ts";
import { ConversationFeed } from "../../src/task-detail/ConversationFeed.tsx";
import { buildConversationItems, type TimelineEntry } from "../../src/task-detail/conversationModel.ts";
import { ReplyBox } from "../../src/task-detail/ReplyBox.tsx";
import "../../src/styles/global.css";

const store = window as unknown as Record<string, unknown[]>;
const log = (name: string, value: unknown) => { (store[name] ??= []).push(value); };

const at = (minute: number) => `2026-12-20T10:${String(minute).padStart(2, "0")}:00.000Z`;
const session = { id: "s1", taskId: "t1", agentType: "claude", role: "single", executor: "claude@local", startedAt: at(0), endedAt: at(4) } as unknown as Session;
const advisorSession = { id: "s2", taskId: "t1", agentType: "codex", role: "advisor", executor: "codex@local", startedAt: at(5), endedAt: null } as unknown as Session;
const question: AdviceQuestion = {
  summary: "草稿要不要也出现在成品面板里。",
  choices: [
    { label: "只放成品", sees: "面板里只有交付的文件", loses: "草稿要去文件里找" },
    { label: "草稿也放", sees: "草稿和成品排在一起", loses: "成品要多找一眼" },
  ],
  recommended: 1, recommendReason: "你说过要看的是成品",
};
const submission = {
  need: "点开就看到成品", unrequested: "没有", dissolve: "不会", basis: "列表和详情读的是两份清单", next: "两处一起改",
  sites: ["列表", "详情"], alternative: null, userImpact: [], summary: "方向没错，漏了一处一样的地方。",
};
const adviceOf = (patch: Partial<ReviewAdvice>): ReviewAdvice => ({
  id: "a1", taskId: "t1", sessionId: "s2", overturnable: patch.status === undefined, trigger: "breaker", status: "decided", runId: "r1", round: 2, lineages: [], previousId: null, userNote: null,
  advisor: { agentType: "codex", executorId: null, model: null, reasoningEffort: null }, conclusion: "incomplete", submission, question: null,
  decidedBy: "advisor", decidedAt: at(6), chosen: null, userReply: null, resolution: null, stance: null, overturned: null, aftermath: null,
  endedNote: null, createdAt: at(5), finishedAt: at(6), ...patch,
} as ReviewAdvice);
const open = { conclusion: null, submission: null, decidedBy: null, decidedAt: null, finishedAt: null } as const;

const STAGES: Record<string, { advice: ReviewAdvice | null; task?: Partial<Task>; said?: string }> = {
  live: { advice: adviceOf({ ...open, status: "running" }), task: { status: "running" }, said: "先看列表和详情各读哪一份清单。接着去看" },
  rejected: { advice: adviceOf({ stance: { kind: "reject", summary: "详情走的是另一条路。", reason: "详情只收交付的文件。", plan: null, at: at(7) } }) },
  asking: { advice: adviceOf({ status: "awaiting_user", conclusion: "requirement", decidedBy: null, decidedAt: null, question }), task: { status: "paused", question: "草稿要不要也出现？" } },
  failed: { advice: adviceOf({ ...open, status: "failed", endedNote: "codex 起不来", finishedAt: at(6), retryable: true, userNote: "只看乱码，不要重做布局" }) },
  void: { advice: adviceOf({ status: "superseded", conclusion: "requirement", decidedBy: null, decidedAt: null, question, endedNote: "还没有定，任务又提了一个新问题" }) },
  // 选了到此为止（没叫醒执行者），之后又起了一句别的。
  halted: { advice: adviceOf({ conclusion: "requirement", decidedBy: "user", decidedAt: at(7), question, chosen: 1, userReply: "只放成品，到此为止", quiet: true }) },
  none: { advice: null },
};
const name = new URLSearchParams(location.search).get("stage") ?? "live";
const stage = STAGES[name]!;
const baseTask = {
  id: `t-${name}`, projectId: "p1", groupId: null, parentId: null, title: "成品面板", body: "把做出来的成品摆给我看", mode: "single",
  status: "done", stage: null, archived: false, handoff: null, question: null, resumePrompt: null, workflowMode: "free", useWorktree: false,
  labels: [], dependsOn: [], resumeDependsOn: [], agentType: "claude", reviewOf: null, createdAt: at(0), updatedAt: at(8), ...stage.task,
} as unknown as Task;
const initial = {
  taskId: baseTask.id, stateVersion: 1, reviews: [], discussions: [], executions: [], advices: stage.advice ? [stage.advice] : [],
} as unknown as FreeWorkflowApiState;

const answers: QuestionRecord[] = name === "halted" ? [{
  id: "q1", question: question.summary, answeredAt: at(7), answer: "只放成品，到此为止", reply: "【答复】\n只放成品，到此为止",
}] : [];
// `written` = 那句答复已经写进会话正文；没有 = 早先的记录，只在问答历史里。
const written = new URLSearchParams(location.search).has("written")
  ? `\n\x1e${JSON.stringify({ t: "user", text: answers[0]!.reply, at: at(7), answerIds: ["q1"], seq: 5, turnStartedAt: null })}\n` : "";
const later: TimelineEntry[] = name === "halted" ? [{ kind: "user", id: "later", text: "再帮我看看配色", attachments: [], at: at(9) }] : [];
const items = buildConversationItems([
  { session, output: `成品面板做好了。${written}`, trace: [] },
  ...(stage.said ? [{ session: advisorSession, output: stage.said, trace: [] }] : []),
], [session, advisorSession], later);

function Page() {
  const [state, setState] = useState(initial);
  // 任务和审查状态是两路各自到的：测试按任意先后换其中一份。
  const [task, setTask] = useState(baseTask);
  Object.assign(window, {
    __task: (patch: Partial<Task>) => setTask((current) => ({ ...current, ...patch })),
    __advices: (advices: Partial<ReviewAdvice>[]) => setState((current) => ({ ...current, advices: advices.map((item) => adviceOf(item)) })),
    __patchAdvice: (patch: Partial<ReviewAdvice>) => setState((current) => ({ ...current, advices: current.advices.map((item) => ({ ...item, ...patch })) })),
  });
  const drawer = useLeftDrawerHost({ resetKey: name });
  const dock = useAdviceDock({
    task, state, ruling: undefined, notify: (text) => log("__notices", text), onChanged: (next) => { log("__changed", true); setState(next); },
    reload: async () => log("__reloads", true),
    openRecord: (item) => drawer.api.open(adviceDrawerEntry({ task, adviceId: item.id, advices: state.advices })),
  });
  return (
    <LeftDrawerProvider value={drawer.api}>
      <div className="task-detail" style={{ height: "100vh" }}>
        <div className="task-detail-body">
          <section className="task-detail-main">
            <ConversationFeed task={task} items={items} questionHistory={answers} historyReady={!new URLSearchParams(location.search).has("unread")} sessions={[session, advisorSession]} loading={false} error={null}
              reviews={[]} discussions={[]} advices={state.advices} adviceActions={adviceBubbleActions(task, state)} />
            <ReplyBox task={task} hasConversation override={dock.override} moreItems={dock.requestItem ? [dock.requestItem] : []}
              actions={<button type="button" className="reply-act fixture-act"><span>再审</span></button>}
              onAnswer={async () => undefined}
              onSend={async (text) => { log("__sent", text); return { started: true } as never; }} />
          </section>
        </div>
        {drawer.drawer}
      </div>
    </LeftDrawerProvider>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><DraftProvider><Page /></DraftProvider></StrictMode>);
