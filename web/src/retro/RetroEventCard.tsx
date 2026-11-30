import { Fragment, memo, useState } from "react";
import { CaretRight } from "@phosphor-icons/react";
import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import { Hl, ProjectTag, TaskDot, type RetroTaskInfo } from "./RetroBits.tsx";
import { dayAnchor, daySpan, eventAnchor, monthDay, STATE_WORD, weekday, WHO_WORD, type RetroItem } from "./retroModel.ts";

// 时间线上的一件事。默认折着：只露出标题、状态、时间跨度、来龙去脉，底下一行「经过 · N 天 · N 步」；
// 点开才有按天的经过、还悬着的、挂着的任务。经过里每一步后面那个小编号就是底下第几条任务，
// 指到哪一头两头一起亮，看得出这一步是在哪条任务里走的。
export const RetroEventCard = memo(function RetroEventCard({
  item,
  open,
  terms,
  project,
  taskInfo,
  redoing,
  onToggle,
  onOpenTask,
  onRedo,
}: {
  item: RetroItem;
  open: boolean;
  terms: string[];
  /** 看好几个项目时才给：给了就在时间跨度前写上项目名。 */
  project: { id: string; name: string } | null;
  taskInfo: (taskId: string) => RetroTaskInfo;
  /** 这个项目哪几天正排着重新整理。 */
  redoing: ReadonlySet<string>;
  onToggle: (key: string) => void;
  onOpenTask: (taskId: string) => void;
  onRedo: (projectId: string, day: string) => void;
}) {
  const [hot, setHot] = useState<string | null>(null);
  const several = item.dayList.length > 1;
  const pending = item.days[item.last]?.open ?? null;
  const label = open
    ? "收起经过"
    : `经过${several ? ` · ${item.dayList.length} 天` : ""} · ${item.stepCount} 步${pending ? " · 有还悬着的" : ""}`;
  const toggle = () => onToggle(item.key);
  const redo = (day: string) => (
    <RedoControl busy={redoing.has(day)} day={day} onRedo={() => onRedo(item.project, day)} />
  );
  const hover = (taskId: string | null) => ({ onMouseEnter: () => setHot(taskId), onMouseLeave: () => setHot(null) });

  return (
    <section className={`retro-event${open ? " is-open" : ""}`} data-retro-anchor={eventAnchor(item.key)}>
      <div className="retro-ev-head">
        <h2><button type="button" aria-expanded={open} onClick={toggle}><Hl text={item.title} terms={terms} /></button></h2>
        <span className={`retro-state is-${item.state}`}>{STATE_WORD[item.state]}</span>
      </div>
      <div className="retro-meta">
        {project && <ProjectTag project={project} />}
        <span>{daySpan(item)} · {item.tasks.length} 条任务</span>
      </div>
      <p className="retro-sum"><Hl text={item.summary} terms={terms} /></p>
      <button type="button" className="retro-expand" aria-expanded={open} onClick={toggle}>
        <CaretRight size={10} weight="bold" aria-hidden="true" />{label}
      </button>
      {open && (
        <div className="retro-more">
          <ol className="retro-flow">
            {item.dayList.map((day) => {
              const seg = item.days[day];
              if (!seg) return null;
              return (
                <Fragment key={day}>
                  {several && (
                    <li className="retro-dayline" data-retro-anchor={dayAnchor(item.key, day)}>
                      <b>{monthDay(day)} {weekday(day)}</b>
                      <span><Hl text={seg.gist} terms={terms} /></span>
                      {redo(day)}
                    </li>
                  )}
                  {seg.steps.map((step, index) => (
                    <li key={`${day}:${index}`} className={`retro-step is-${step.who}`}>
                      <time>{step.time}</time>
                      <span className="retro-who">{WHO_WORD[step.who]}</span>
                      <p>
                        <Hl text={step.text} terms={terms} />
                        {step.task && (
                          <Cite
                            n={item.tasks.indexOf(step.task) + 1}
                            info={taskInfo(step.task)}
                            hot={hot === step.task}
                            onOpen={() => onOpenTask(step.task!)}
                            {...hover(step.task)}
                          />
                        )}
                      </p>
                    </li>
                  ))}
                </Fragment>
              );
            })}
          </ol>
          {pending && <p className="retro-open-q"><b>还悬着</b><Hl text={pending} terms={terms} /></p>}
          <ul className="retro-tasks">
            {item.tasks.map((taskId, index) => {
              const info = taskInfo(taskId);
              return (
                <li key={taskId}>
                  <button
                    type="button"
                    className={`${hot === taskId ? "is-hot" : ""}${info.exists ? "" : " is-off"}`}
                    disabled={!info.exists}
                    onClick={() => onOpenTask(taskId)}
                    {...hover(taskId)}
                  >
                    <span className="retro-task-n">{index + 1}</span>
                    <TaskDot indicator={info.indicator} />
                    <span className="retro-task-t"><Hl text={info.title} terms={terms} /></span>
                  </button>
                </li>
              );
            })}
            {!several && <li className="retro-tasks-end">{redo(item.first)}</li>}
          </ul>
        </div>
      )}
    </section>
  );
});

function Cite({ n, info, hot, onOpen, onMouseEnter, onMouseLeave }: {
  n: number;
  info: RetroTaskInfo;
  hot: boolean;
  onOpen: () => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}) {
  const tip = useHoverTip({ placement: "above" });
  return (
    <>
      <button
        type="button"
        className={`retro-cite${hot ? " is-hot" : ""}`}
        aria-label={`打开任务：${info.title}`}
        disabled={!info.exists}
        {...tip.anchorProps}
        onMouseEnter={(event) => { tip.anchorProps.onMouseEnter(event); onMouseEnter(); }}
        onMouseLeave={() => { tip.anchorProps.onMouseLeave(); onMouseLeave(); }}
        onClick={() => { tip.hide(); onOpen(); }}
      >
        {n > 0 ? n : "·"}
      </button>
      <HoverTip at={tip.at}>{info.title}</HoverTip>
    </>
  );
}

// 「重新整理这天」只在指到那一天（或那件事）时才露出来；排着的时候一直写着，整理完就没了。
function RedoControl({ busy, day, onRedo }: { busy: boolean; day: string; onRedo: () => void }) {
  if (busy) return <span className="retro-redo is-busy">正在重新整理</span>;
  return (
    <button type="button" className="retro-redo" aria-label={`重新整理 ${monthDay(day)}`} onClick={onRedo}>
      重新整理这天
    </button>
  );
}
