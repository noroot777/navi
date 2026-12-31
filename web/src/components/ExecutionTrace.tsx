import { useRef, useState } from "react";
import { ArrowsInLineVertical, CaretRight, File, Globe, Lightbulb, ListChecks, MagnifyingGlass, PencilSimple, Plug, Pulse, Robot, TerminalWindow, WarningCircle, X } from "@phosphor-icons/react";
import { isVisibleExecutionEvent, type ExecutionEvent } from "@navi/shared/conversation/executionTrace";
import { describeEvent, executionTone, hasExecutionError, hasExecutionNotice, isFlatStep, liveLabel, mergeRetryRuns, pastSummary, stepIcon, type StepView } from "@navi/shared/conversation/executionWords";
import { useSwapText } from "../lib/useSwapText.ts";
import { useNow } from "../lib/useNow.ts";
import { useStagger } from "../lib/motion/index.ts";
import { formatDuration } from "../task-detail/utils.ts";
import "./live-strip.css";

/* 执行过程:收着是一句话(在跑时「正在读 ReplyBox.tsx」,做完「读了 2 个文件，跑了 1 条命令」),
   点开一步一行(「读 ReplyBox.tsx」),每一行再点开是「字段 值」,原始参数再折一层。
   说法全在 shared/src/conversation/ 的 executionWords.ts 与 toolPhrase.ts(手机上的由服务端用同一份算好),这里只管画。 */

function StepIcon({ view }: { view: StepView }) {
  const props = { size: 13, "aria-hidden": true } as const;
  switch (stepIcon(view)) {
    case "error": return <X {...props} />;
    // 提示跟系统旁注里那身琥珀同一个图形(SystemNotice 的 eventIcon):同一类语气,
    // 换个地方出现时不该换一副长相。
    case "notice": return <WarningCircle {...props} weight="fill" />;
    // 压缩：上下两头往中间那条线收。跟别的步骤同一身灰，没压成的那次走异常、照旧是红的。
    case "compaction": return <ArrowsInLineVertical {...props} />;
    case "thinking": return <Lightbulb {...props} />;
    case "read": return <File {...props} />;
    case "search": return <MagnifyingGlass {...props} />;
    case "edit": return <PencilSimple {...props} />;
    case "run": return <TerminalWindow {...props} />;
    case "web": return <Globe {...props} />;
    case "dispatch": return <Robot {...props} />;
    case "wait": return <Pulse {...props} />;
    case "todo": return <ListChecks {...props} />;
    case "other": return <Plug {...props} />;
  }
}

function StepHead({ view }: { view: StepView }) {
  return (
    <>
      <StepIcon view={view} />
      <span className="task-tool-verb">{view.verb}</span>
      {view.object && <span className={`task-tool-object${view.mono ? " is-mono" : ""}`}>{view.object}</span>}
      {view.tail && <span className="task-tool-tail">{view.tail}</span>}
    </>
  );
}

/** 一步。说得完的就是一行字;还有话的(字段、装不下的原文)做成能点开的。 */
function StepLine({ event }: { event: ExecutionEvent }) {
  const view = describeEvent(event);
  const className = `task-tool-line task-tool-line--${view.tone}${view.failed ? " is-failed" : ""}`;
  if (isFlatStep(view)) {
    return <div className={`${className} is-flat`}><span className="task-tool-head"><StepHead view={view} /></span></div>;
  }
  return (
    <details className={className}>
      <summary><StepHead view={view} /></summary>
      <div className="task-tool-more">
        {!!view.fields.length && (
          <dl className="task-tool-fields">
            {view.fields.map(([key, value], index) => (
              <div key={`${key}:${index}`}>
                <dt>{key}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        )}
        {view.raw && (view.fields.length
          ? (
            <details className="task-tool-raw">
              <summary>原始参数</summary>
              <pre>{view.raw}</pre>
            </details>
          )
          // 思考、异常、长提示没有字段可拆:点开直接就是原文。
          : <pre>{view.raw}</pre>)}
      </div>
    </details>
  );
}

/** 折叠条做完以后的那句话(「读了 2 个文件，跑了 1 条命令」)。 */
export { pastSummary as executionSummaryText };

export { hasExecutionError, hasExecutionNotice };

/** 折叠块外壳的类名。 */
export function executionBlockTone(events: ExecutionEvent[]): string {
  const tone = executionTone(events);
  return tone ? ` has-${tone}` : "";
}

/**
 * `<summary>` 的内容:折角 + 那一句话。
 *
 * 在跑时这句话跟着最新的一步走(「正在读 ReplyBox.tsx」),每一句至少停一秒、来得快的只留
 * 最新的(useSwapText),字上扫一道光;做完原地换成过去式摘要。不会过几秒又退回成计数。
 *
 * `awaiting` = **此刻**正卡在上游等回话:那句提示常驻在这一行上(见 liveLabel)。它必须由
 * 调用方按自己那条路上的恢复信号算 —— 这里看不见正文,拿「最后一条事件是提示」当替代品
 * 就会在上游恢复后一直写着正在重试。缺省 false:算不出来时宁可按普通一步说。
 */
export function ExecutionSummaryLine(
  { events, running, awaiting = false, since }: { events: ExecutionEvent[]; running: boolean; awaiting?: boolean; since?: string | null },
) {
  events = events.filter(isVisibleExecutionEvent);
  const text = running ? liveLabel(events, awaiting) : pastSummary(events);
  const { shown, phase } = useSwapText(text, { dwellMs: running ? 1000 : 0 });
  return (
    <>
      <CaretRight className="task-execution-caret" size={12} weight="bold" aria-hidden="true" />
      {/* 等上游回话时没有东西在动：字上不扫光（run-9）。 */}
      <span className={`task-execution-label swap${phase ? ` ${phase}` : ""}${running && !awaiting ? " shim" : ""}`}>{shown}</span>
      {running && since && <LiveTime since={since} />}
    </>
  );
}

/** 在跑的那一行后面跟着这一轮已经跑了多久，过 2 秒才出（run-2）。 */
function LiveTime({ since }: { since: string }) {
  const now = useNow(true);
  const start = Date.parse(since);
  if (!Number.isFinite(start) || now - start < 2000) return null;
  return <span className="task-execution-live-time num">{formatDuration(now - start)}</span>;
}

/** 光秃秃的事件行列表。外面已经有折叠壳时用它，别再套一层 `<details>`。 */
export function ExecutionEventList({ events }: { events: ExecutionEvent[] }) {
  events = mergeRetryRuns(events.filter(isVisibleExecutionEvent));
  if (!events.length) return null;
  return (
    <div className="task-execution-events">
      {events.map((event, index) => (
        <StepLine event={event} key={`${event.kind}:${index}`} />
      ))}
    </div>
  );
}

export function ExecutionDetails(
  { events, running, awaiting = false, since }: { events: ExecutionEvent[]; running: boolean; awaiting?: boolean; since?: string | null },
) {
  events = events.filter(isVisibleExecutionEvent);
  // 你点开的那一下，各步一条接一条出来（08「点睛」依次展开）。
  const block = useRef<HTMLDetailsElement>(null);
  const [opened, setOpened] = useState(0);
  useStagger(block, ".task-execution-events > *", opened);
  if (!events.length) return null;
  /* data-selection-chrome:选中一段会话时整块不算正文。折叠条本身是 `summary`,选文那边
     认语义就够;要标的是**展开之后那些事件行** —— 它们是一堆普通 div,语义上说不出
     「这不是用户要的那段话」,只能在这里声明(见 side-chat/selectionContent.ts)。 */
  return (
    <details ref={block} className={`task-execution-block${executionBlockTone(events)}${running ? " is-live" : ""}`} data-selection-chrome="">
      <summary onClick={() => { if (!block.current?.open) setOpened((count) => count + 1); }}>
        <ExecutionSummaryLine events={events} running={running} awaiting={awaiting} since={since} />
      </summary>
      <ExecutionEventList events={events} />
    </details>
  );
}
