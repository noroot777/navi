import type { ReactNode } from "react";
import type { TaskListItem } from "@navi/shared";
import { adviceChoiceText, type ReviewAdvice } from "@navi/shared/review-advice";
import { ArrowsOutSimple } from "@phosphor-icons/react";
import { useLeftDrawer, type LeftDrawerEntry } from "../components/LeftDrawer.tsx";
import { MarkdownBody } from "../components/MarkdownBody.tsx";
import { InspRecord, InspTool } from "../inspector/parts.tsx";
import { formatInstant } from "../task-detail/utils.ts";
import { adviceBubbleText, adviceOverturnText, adviceRuledText, adviceStanceLead, adviceState, adviceUserPick, adviceVoidText } from "./adviceModel.ts";
import { AdviceChoiceTable } from "./AdviceChoiceTable.tsx";
import { SpeakingLine } from "./TalkOverview.tsx";
import { useFreeWorkflowSnapshot } from "./useFreeWorkflowState.ts";

const TRIGGER: Record<ReviewAdvice["trigger"], (advice: ReviewAdvice) => string> = {
  breaker: () => "同一个问题反复修不好",
  dispute: (advice) => `执行者不认第 ${advice.round ?? 1} 轮审查意见`,
  manual: () => "你请它看的",
  recurred: () => "顾问看过之后，同一个问题又出现了",
};

const list = (items: readonly string[]) => items.map((item) => `- ${item}`).join("\n");

/** 一次顾问的全部：从用户听得懂的（结论、你要的是什么、选项、你定了什么）往技术细节走，没有的那几节不出现。 */
function adviceSections(advice: ReviewAdvice): { title: string; sub?: string; body: ReactNode }[] {
  const { submission: said, question, stance, overturned, aftermath } = advice;
  const live = adviceState(advice) === "live";
  const { lead, text } = adviceBubbleText(advice);
  const markdown = (title: string, value: string | null | undefined, sub?: string) => value?.trim() ? [{ title, sub, body: <MarkdownBody text={value} /> }] : [];
  const picked = advice.chosen ? question?.choices[advice.chosen - 1] : null;
  const ruled = adviceRuledText(advice);
  const voided = adviceVoidText(advice);
  // 答提问的那种，原话里带着选项那一句（服务端拼的），只留他自己补的。
  const wrote = (advice.userReply ?? "").replace(picked ? adviceChoiceText(picked) : "", "").trim();
  return [
    ...markdown("你写的话", advice.userNote),
    { title: live ? "顾问" : lead, body: live ? <SpeakingLine className="debate-record-live" /> : <p className="debate-record-gist">{text}</p> },
    ...(voided ? [{ title: "已作废", body: <p className="debate-record-gist">{voided}</p> }] : []),
    // 没等它收完就停下、换了方向的，交上来的卷子照样看得到。
    ...(adviceState(advice) === "failed" && said ? markdown("停下之前它写的", said.summary) : []),
    ...markdown("来龙去脉", question?.context?.length ? list(question.context) : null),
    ...markdown("你真正要的", said?.need),
    ...(question ? [{ title: said ? question.summary : "可以怎么选", body: <AdviceChoiceTable question={question} chosen={advice.decidedBy === "user" ? advice.chosen : null} /> }] : []),
    ...(ruled ? [{ title: "已替你定", body: <p className="debate-record-gist">{ruled}</p> }] : []),
    ...(advice.decidedBy === "user" && !overturned
      ? markdown("你定了", [picked?.label ?? adviceUserPick(advice), wrote].filter(Boolean).join("\n\n"), formatInstant(advice.decidedAt))
      : []),
    ...(overturned ? [{ title: adviceOverturnText(advice)!, sub: formatInstant(overturned.at), body: overturned.note ? <MarkdownBody text={overturned.note} /> : null }] : []),
    ...(stance ? [{
      title: adviceStanceLead(advice)!, sub: formatInstant(stance.at),
      body: <><p className="debate-record-gist">{stance.summary}</p>
        {stance.reason && <MarkdownBody text={stance.reason} />}
        {stance.plan && <MarkdownBody text={`打算这么改：${stance.plan}`} />}</>,
    }] : []),
    ...(aftermath ? [{
      title: "之后那轮审查",
      body: <p className="debate-record-gist">{`第 ${aftermath.round} 轮${aftermath.conclusion === "verified" ? "通过了" : "没通过"}${aftermath.recurred ? "，同一个问题还在" : aftermath.conclusion === "verified" ? "" : "，但不是这个问题了"}`}</p>,
    }] : []),
    ...markdown("在不在追你没要求的东西", said?.unrequested),
    ...markdown("需求改一改，这类问题会不会没了", said?.dissolve),
    ...markdown("依据", said?.basis),
    ...markdown("建议怎么做", said?.next),
    ...markdown("全部同类位置", said?.sites.length ? list(said.sites) : null),
    ...markdown("换成什么做法", said?.alternative),
  ];
}

export type AdviceDrawerSource = {
  task: Pick<TaskListItem, "id">;
  adviceId: string;
  /** 开的那一刻手上那份记录：这个页面上没人在拉状态时（夹具）照它画。 */
  advices: readonly ReviewAdvice[] | null | undefined;
};

/** 跟着长：这个任务页上已经有人在拉自由工作流状态，这里只跟着看。 */
function useAdvice(source: AdviceDrawerSource): ReviewAdvice | null {
  const live = useFreeWorkflowSnapshot(source.task.id)?.advices ?? source.advices;
  return live?.find((item) => item.id === source.adviceId) ?? null;
}

function AdviceRecordTitle({ source }: { source: AdviceDrawerSource }) {
  const advice = useAdvice(source);
  return <>{advice ? TRIGGER[advice.trigger](advice) : "顾问"}</>;
}

function AdviceRecordBody({ source }: { source: AdviceDrawerSource }) {
  const advice = useAdvice(source);
  if (!advice) return <p className="debate-record-missing">这次顾问的记录还没读到。</p>;
  return (
    <div className="debate-record">
      {adviceSections(advice).map((section) => (
        <section key={section.title} className="debate-record-seg" aria-label={section.title}>
          <header><b>{section.title}</b>{section.sub && <span>{section.sub}</span>}</header>
          {section.body}
        </section>
      ))}
    </div>
  );
}

/** 左侧抽屉里那一屉：一次顾问一个 key。跟审查报告、辩论、讨论那几屉同一个位置，互斥。 */
export function adviceDrawerEntry(source: AdviceDrawerSource): LeftDrawerEntry {
  return {
    key: `advice:${source.task.id}:${source.adviceId}`,
    kind: "顾问",
    title: <AdviceRecordTitle source={source} />,
    ariaLabel: "顾问的完整判断",
    closeLabel: "关闭顾问的判断",
    body: <AdviceRecordBody source={source} />,
  };
}

export const adviceRecordKey = (id: string) => `advice:${id}`;

/** 「审议」格里的一次顾问：跟审查各轮、讨论排在同一列记录里。 */
export function FreeReviewAdvice({ task, advice, advices, open, onToggle }: {
  task: Pick<TaskListItem, "id">;
  advice: ReviewAdvice;
  advices: readonly ReviewAdvice[];
  open: boolean;
  onToggle: () => void;
}) {
  const drawer = useLeftDrawer();
  const state = adviceState(advice);
  const entry = adviceDrawerEntry({ task, adviceId: advice.id, advices });
  const status = state === "live" ? "在看" : state === "awaiting" ? "等你选" : state === "failed" ? "没有判断" : state === "void" ? "已作废" : advice.overturned ? "已推翻" : "有结论";
  const { lead, text } = adviceBubbleText(advice);
  const stance = adviceStanceLead(advice);
  const voided = adviceVoidText(advice);
  return (
    <InspRecord
      data-record={adviceRecordKey(advice.id)}
      title="顾问"
      sub={advice.advisor?.agentType}
      status={status}
      tone={state === "live" ? "live" : state === "failed" ? "bad" : "plain"}
      open={open}
      onToggle={onToggle}
    >
      <div className="dispute-record">
        <section className="dispute-part" aria-label="顾问的判断">
          <header>
            <b>{lead}</b>
            {drawer && (
              <InspTool label="在左侧读完整判断" placement="left" aria-pressed={drawer.activeKey === entry.key}
                onClick={() => (drawer.activeKey === entry.key ? drawer.close() : drawer.open(entry))}>
                <ArrowsOutSimple size={14} aria-hidden="true" />
              </InspTool>
            )}
          </header>
          <p className="dispute-part-gist">{text}</p>
          {voided && <p className="dispute-part-gist">{`已作废：${voided}`}</p>}
        </section>
        {stance && (
          <section className="dispute-part" aria-label="执行者的表态">
            <header><b>{stance}</b></header>
            <p className="dispute-part-gist">{advice.stance!.summary}</p>
          </section>
        )}
      </div>
    </InspRecord>
  );
}
