import { useEffect, useMemo, useState } from "react";
import type { Task, TaskListItem } from "@navi/shared";
import { CaretDown, CaretRight } from "@phosphor-icons/react";
import { dispatchBranch, dispatchBranchAccepted, dispatchLevel, createDispatchView } from "../../lib/dispatchFamily.ts";
import { dispatchHolderOf, dispatchHoldPhrase, dispatchedLive } from "../../lib/dispatchHold.ts";
import { dispatchedOf, dispatchFacts, dispatchTally, memoTodosBelow } from "../../lib/dispatchTree.ts";
import { memoTodoTag, type MemoTodoLine } from "../../lib/taskLook.ts";
import { MemoTodoTag } from "../../task-memos/MemoTodoTag.tsx";
import { useMemoTodos } from "../../task-memos/memoTodoStore.ts";
import { DispatchGlyph, dispatchGlyphSaid } from "../../components/DispatchGlyph.tsx";
import { InspectorHeadActions } from "../../inspector/index.ts";
import type { Notify } from "../../lib/notify.ts";
import { dispatchedMeta, dispatchedOrder, dispatchedWord, type DispatchedMeta } from "./dispatchedRows.ts";
import { DispatchHoldKey } from "./DispatchHoldKey.tsx";
import type { DispatchFoldState } from "./dispatchFolds.ts";

export function DispatchedInspector({ task, allTasks, onOpenTask, onTaskUpdated, notify, foldState }: {
  task: TaskListItem;
  allTasks: readonly TaskListItem[];
  onOpenTask: (taskId: string) => void;
  onTaskUpdated: (task: Task) => void;
  notify: Notify;
  foldState: DispatchFoldState;
}) {
  const branch = useMemo(() => dispatchBranch(task, allTasks), [task, allTasks]);
  return <SubtaskTable key={task.id} {...{ task, allTasks, onOpenTask, onTaskUpdated, notify, foldState }} branch={branch} />;
}

function SubtaskTable({ task, allTasks, onOpenTask, onTaskUpdated, notify, branch, foldState }: Parameters<typeof DispatchedInspector>[0] & {
  branch: ReturnType<typeof dispatchBranch>;
}) {
  const { root, children } = branch;
  const direct = dispatchedOf(allTasks, root.id);
  const { folds, toggle } = foldState;
  const [hint, setHint] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const ticking = allTasks.some((item) => item.startedAt && !item.endedAt);
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  const facts = useMemo(() => dispatchFacts(allTasks), [allTasks]);
  const dispatchView = useMemo(() => createDispatchView(allTasks), [allTasks]);
  const holder = dispatchHolderOf(task.id, new Map(allTasks.map((item) => [item.id, item])));
  // 每一行挂它自己记着的「N 待办」；一处收起来（名下那一层、「N 条已验收」）时，收进去的那几条
  // 记的待办挂到收起它们的那一行 / 那颗键上 —— 收起来不等于不欠了。
  const memoTodos = useMemoTodos();
  const below = (item: TaskListItem): MemoTodoLine[] => memoTodosBelow(children, memoTodos, item.id);
  const own = (item: TaskListItem): readonly MemoTodoLine[] => memoTodos.get(item.id) ?? [];
  const mark = (item: TaskListItem) => {
    const look = dispatchView.look(item);
    return look.mark ? <i className={`workspace-status-dot workspace-status-dot--${look.mark}`} aria-hidden="true" /> : null;
  };
  const row = (item: TaskListItem, seen: ReadonlySet<string>) => {
    const accepted = dispatchBranchAccepted(item, children);
    const level = dispatchLevel(children, item.id, task.id);
    const open = (hint && dispatchLevel(children, item.id, hint).containsSelection) || (folds.get(item.id) ?? level.branchOpen);
    const count = dispatchTally(facts, item.id);
    const signal = dispatchView.look(item).below;
    const { word, tone } = dispatchedWord(item);
    const meta = !accepted ? dispatchedMeta(item, now) : null;
    const branch = open && (children.get(item.id)?.length ?? 0) > 0;
    const todo = memoTodoTag(branch ? own(item) : [...own(item), ...below(item)]);
    return <li key={item.id}>
      <div data-subtask-id={item.id} className={`dispatched-row${hint === item.id ? " is-hinted" : ""}${accepted ? " is-settled" : ""}${branch ? " has-branch" : ""}`}>
        <span className="dispatched-row__mark">{mark(item) ?? <i className="dispatched-pip--quiet" />}</span>
        <span className="dispatched-row__top">
          <button type="button" className="dispatched-row__title" onClick={() => onOpenTask(item.id)}>{item.title || "未命名任务"}</button>
          <MemoTodoTag tag={todo} onClick={() => onOpenTask(item.id)} />
          {count != null && <button type="button" className="dispatched-fold" aria-label={dispatchGlyphSaid(count, signal)} aria-expanded={open} onClick={() => toggle(item.id, open)}><DispatchGlyph below={signal} />{count}<CaretDown size={10} className="dispatched-fold__caret" aria-hidden="true" /></button>}
        </span>
        {!accepted && <em className={tone ? `is-${tone}` : undefined}>{word}</em>}
        {meta && <MetaLine meta={meta} />}
      </div>
      {branch && list(item.id, seen)}
    </li>;
  };
  const list = (parentId: string, seen: ReadonlySet<string>) => {
    if (seen.has(parentId)) return null;
    const next = new Set(seen).add(parentId);
    const level = dispatchLevel(children, parentId, task.id);
    // 「N 条已验收」只用来把收完尾的跟还没收尾的分开；一层全验收了就没什么可分的，直接列出来
    //（这一层显不显示归父行的折叠键管），不再多一个不是任务的节点。
    const grouped = level.accepted.length > 0 && level.rest.length > 0;
    const open = !grouped || (hint && dispatchLevel(children, parentId, hint).selectedInAccepted) || (folds.get(`accepted:${parentId}`) ?? level.acceptedOpen);
    const hidden = open ? null : memoTodoTag(level.accepted.flatMap((item) => [
      ...own(item).map((line) => ({ ...line, from: item.title || "未命名任务" })), ...below(item),
    ]));
    return <ul className="dispatched-list">
      {grouped && <li><button type="button" className="dispatched-accepted" aria-expanded={open} onClick={() => toggle(`accepted:${parentId}`, open)}><CaretRight size={10} aria-hidden="true" /><span className="dispatched-accepted__label">{level.accepted.length} 条已验收<MemoTodoTag tag={hidden} /></span></button></li>}
      {open && level.accepted.map((item) => row(item, next))}
      {level.rest.map((item) => row(item, next))}
    </ul>;
  };
  const finished = direct.filter((item) => item.status === "done" || dispatchBranchAccepted(item, children)).length;
  const summary = [`${finished}/${direct.length}`, dispatchedOrder(direct)].filter(Boolean).join(" · ");
  return <div className={`dispatched-pane${root.dispatchHoldAt ? " is-held" : ""}`}>
    <InspectorHeadActions><small className="dispatched-summary">{summary}</small></InspectorHeadActions>
    {!holder && <DispatchHoldKey task={root} live={dispatchedLive(allTasks, root.id)} onTaskUpdated={onTaskUpdated} notify={notify} />}
    {(holder || root.dispatchHoldAt) && <p className="dispatched-head">{holder
      ? <button type="button" className="dispatched-head__holder" onClick={() => onOpenTask(holder.id)}>{dispatchHoldPhrase(holder)}</button>
      : root.dispatchHoldPendingAt ? "正在停下" : "已全部停下"}</p>}
    <div className="dispatched-pips" aria-label="直接子任务">{direct.map((item) => <button type="button" key={item.id} aria-label={item.title || "未命名任务"} onClick={() => onOpenTask(item.id)} onMouseEnter={() => setHint(item.id)} onMouseLeave={() => setHint(null)} onFocus={() => setHint(item.id)} onBlur={() => setHint(null)}>{mark(item) ?? <i className="dispatched-pip--quiet" />}</button>)}</div>
    <div aria-label="子任务">{list(root.id, new Set())}</div>
    {!(children.get(root.id)?.length) && <p className="dispatched-head">还没有子任务</p>}
  </div>;
}

// 小字占满标题下面整行（连状态词底下也用上）；干活那句只截执行器，时长不折行。
function MetaLine({ meta }: { meta: DispatchedMeta }) {
  if ("ask" in meta) return <small className="dispatched-row__ask">{meta.ask}</small>;
  return <small className="dispatched-row__run">
    {meta.executor && <span className="dispatched-row__who">{meta.executor}</span>}
    {meta.duration && <span className="dispatched-row__took">{meta.duration}</span>}
  </small>;
}
