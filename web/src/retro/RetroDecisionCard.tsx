import { memo } from "react";
import type { RetroDecision } from "@navi/shared/retro";
import { Hl, ProjectTag, type RetroTaskInfo } from "./RetroBits.tsx";
import { decisionAnchor, monthDay } from "./retroModel.ts";

// 决策视图里的一条：谁定的、定了什么、为什么、没选什么，出自哪件事（点了回到事视图、跳到那天）
// 和哪条任务。
export const RetroDecisionCard = memo(function RetroDecisionCard({
  decision,
  eventTitle,
  terms,
  project,
  taskInfo,
  onGoto,
  onOpenTask,
}: {
  decision: RetroDecision;
  /** 出自的那件事的标题（服务端跟着决策给）；null = 那件事已经不在了，不画链接。 */
  eventTitle: string | null;
  terms: string[];
  project: { id: string; name: string } | null;
  taskInfo: (taskId: string) => RetroTaskInfo;
  onGoto: (eventKey: string, day: string, eventTitle: string) => void;
  onOpenTask: (taskId: string) => void;
}) {
  const you = decision.who === "you";
  const task = decision.task ? taskInfo(decision.task) : null;
  return (
    <section className="retro-decision" data-retro-anchor={decisionAnchor(decision.id)}>
      <div className={`retro-dc-who${you ? " is-you" : ""}`}>{you ? "你定的" : "智能体的判断"}</div>
      <h3><Hl text={decision.decision} terms={terms} /></h3>
      <p className="retro-why"><Hl text={decision.why} terms={terms} /></p>
      {decision.instead && <p className="retro-instead"><b>没选</b><Hl text={decision.instead} terms={terms} /></p>}
      <div className="retro-from">
        {project && <ProjectTag project={project} />}
        <span>{monthDay(decision.day)} {decision.time}</span>
        {eventTitle && (
          <span>出自 <button type="button" onClick={() => onGoto(decision.event, decision.day, eventTitle)}><Hl text={eventTitle} terms={terms} /></button></span>
        )}
        {task && decision.task && (
          task.exists
            ? <span>· 任务 <button type="button" onClick={() => onOpenTask(decision.task!)}>{task.title}</button></span>
            : <span>· {task.title}</span>
        )}
      </div>
    </section>
  );
});
