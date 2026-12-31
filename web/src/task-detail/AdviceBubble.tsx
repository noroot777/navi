import { useId, useState, type ReactNode } from "react";
import type { ReviewAdvice } from "@navi/shared/review-advice";
import { ListBullets } from "@phosphor-icons/react";
import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import { useLeftDrawer } from "../components/LeftDrawer.tsx";
import { AdviceMark } from "../free-workflow/AdviceMark.tsx";
import { adviceDrawerEntry } from "../free-workflow/AdviceRecord.tsx";
import {
  adviceBubbleText, adviceOverturnText, adviceRuledText, adviceStanceLead, adviceState, adviceUserPick, adviceVoidText,
} from "../free-workflow/adviceModel.ts";
import { BubbleKey, BubbleShell } from "./BubbleShell.tsx";
import type { ConversationAdviceRow } from "./conversationAdviceRows.ts";
import { RetryCta } from "./RetryCta.tsx";
import { currentStep, latestSaid } from "./reviewProgress.ts";
import { durationBetween, formatInstant } from "./utils.ts";

/** 气泡上能按的两件事；此刻给不给由宿主判（free-workflow/adviceModel.ts），只读视图不传。 */
export type AdviceBubbleActions = {
  /** 「推翻」：null = 不给；`blocked` = 按不动的原因。 */
  overturn: { blocked: string | null; run: () => void } | null;
  /** 「再请一次」。 */
  again: (() => void) | null;
};

/** 「推翻」那颗字键：按不动时指上去说为什么。 */
function OverturnKey({ blocked, run }: { blocked: string | null; run: () => void }) {
  const tip = useHoverTip();
  return (
    <>
      <button type="button" className="advice-overturn" aria-disabled={blocked ? true : undefined} {...(blocked ? tip.anchorProps : {})}
        onClick={() => { if (!blocked) run(); }}>推翻</button>
      {blocked && <HoverTip at={tip.at}>{blocked}</HoverTip>}
    </>
  );
}

/**
 * 一次请顾问在会话里的那一颗气泡，从在看到有结论到执行者表态一直是它（骨架同审查、辩论、讨论：BubbleShell）。
 *
 * 气泡里：在看的时候是它刚说完的那一句，原地换字；有了结论写结论和一句话；它替你定了的写定了什么、后面「推翻」；
 * 执行者看过以后写采纳还是拒绝、为什么。没问成的写原因，刷新后照样在。
 *
 * 点法：点气泡 = 左侧抽屉读完整判断（再点收起），没有抽屉的地方就在下面摊开它的过程；浮出那一行的列表键 = 就地
 * 摊开它的过程（它读了什么、说了什么）。气泡下面只有要你动手的那一句（修复没有自动开始……）和「再请一次」。
 */
export function AdviceBubble({ row, task, advices, current, answered, actions, fallback }: {
  row: ConversationAdviceRow;
  task: { id: string };
  advices: readonly ReviewAdvice[] | null | undefined;
  /** 它是会话里最后那件事：在跑的那一步写在气泡下面，没问成的才带红、才给「再请一次」。 */
  current: boolean;
  /** 用户定的那一句已经作为他的答复画在会话里了（adviceAnswerShown）。 */
  answered: boolean;
  actions: AdviceBubbleActions;
  fallback: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const drawer = useLeftDrawer();
  const { advice } = row;
  const live = advice ? adviceState(advice) === "live" : false;
  const own = row.items.filter((item) => item.kind === "agent");
  const shown = advice ? adviceBubbleText(advice, live ? latestSaid(own, true) : null) : { lead: "", text: formatInstant(row.startedAt) };
  const [last, setLast] = useState(shown.text);
  const [swapped, setSwapped] = useState(false);
  if (shown.text !== last) {
    setLast(shown.text);
    setSwapped(true);
  }
  const lane = open && !!row.items.length && <div className="turn-footnote-lane debate-bubble-lane" id={bodyId}>{fallback}</div>;
  const toggle = () => setOpen((value) => !value);
  const entry = advice && drawer ? adviceDrawerEntry({ task, adviceId: advice.id, advices }) : null;
  const reading = !!entry && drawer?.activeKey === entry.key;
  const step = live && current ? currentStep(own.at(-1)) : null;
  const ruled = advice && adviceRuledText(advice);
  const picked = advice && !answered && adviceUserPick(advice);
  const stance = advice && adviceStanceLead(advice);
  const voided = advice && adviceVoidText(advice);
  const overturned = advice && adviceOverturnText(advice);
  const known = advice ? adviceState(advice) : "settled";
  const state = known === "failed" && !current ? "settled" : known;
  const again = current ? actions.again : null;
  const meta = [advice?.advisor?.agentType, advice && !live ? durationBetween(advice.createdAt, advice.finishedAt) : null, formatInstant(advice?.createdAt ?? row.startedAt)]
    .filter(Boolean).join(" · ");
  return (
    <BubbleShell
      className={`debate-bubble advice-bubble is-${state}${live ? " is-pending" : ""}`}
      name="顾问"
      meta={meta}
      keys={entry && row.items.length > 0 && (
        <BubbleKey label="看它的过程" expanded={open} controls={bodyId} onClick={toggle}><ListBullets size={14} aria-hidden="true" /></BubbleKey>
      )}
      below={<>
        {step && <p className="review-progress-now"><span className="review-progress-step">{step}</span></p>}
        {(row.after.length > 0 || again) && (
          <p className="advice-after">
            {row.after.map((line) => <span key={line}>{line}</span>)}
            {again && <RetryCta label="再请一次" run={async () => again()} />}
          </p>
        )}
        {lane}
      </>}
    >
      <button
        type="button"
        className="review-verdict-text"
        aria-label={`${["顾问", shown.lead, shown.text].filter(Boolean).join("：")}${entry ? "，在左侧读完整判断" : ""}`}
        aria-expanded={entry ? reading : open}
        aria-controls={entry ? undefined : bodyId}
        onClick={() => (entry ? reading ? drawer!.close() : drawer!.open(entry) : toggle())}
      >
        {live && <span className="workspace-status-dot workspace-status-dot--run review-progress-dot" aria-hidden="true" />}
        <span key={shown.text} className={`debate-bubble-say${swapped ? " is-fresh" : ""}`} data-selection-content="">
          <AdviceMark />{shown.lead && <b>{shown.lead}</b>}{shown.text}
        </span>
      </button>
      {ruled && (
        <p className="advice-line"><b>已替你定</b>{ruled}{actions.overturn && <OverturnKey {...actions.overturn} />}</p>
      )}
      {voided && <p className="advice-line"><b>已作废</b>{voided}</p>}
      {picked && <p className="advice-line"><b>你定了</b>{picked}</p>}
      {overturned && <p className="advice-line"><b>{overturned}</b>{advice.trigger === "dispute" ? advice.overturned?.note : null}</p>}
      {stance && (
        <p className="advice-line">
          <b>{stance}</b>{advice.stance!.summary}
          {advice.stance!.kind !== "adopt" && advice.stance!.reason && <span className="advice-reason">{advice.stance!.reason}</span>}
        </p>
      )}
    </BubbleShell>
  );
}
