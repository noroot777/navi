import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ProjectView, TaskListItem } from "@navi/shared";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { hasOpenLayer } from "../lib/useDismissable.ts";
import { RetroDecisionCard } from "./RetroDecisionCard.tsx";
import { RetroEventCard } from "./RetroEventCard.tsx";
import { RetroGlance, type GlanceEntry } from "./RetroGlance.tsx";
import { taskInfoLookup } from "./RetroBits.tsx";
import { RetroToolbar, type RetroViewKind } from "./RetroToolbar.tsx";
import type { ProjectPick } from "./RetroProjectPicker.tsx";
import {
  axisDays, dayAnchor, decisionAnchor, decisionText, eventAnchor, eventText, groupByDay, hitsAll,
  monthDay, opensForSearch, relativeDay, searchTerms, sortDecisions, toItems,
} from "./retroModel.ts";
import { useRetroData } from "./useRetroData.ts";
import { contentTop, useRetroNavigation, type JumpOptions } from "./useRetroNavigation.ts";
import "./retro.css";

// 工作回顾整页：把做过的活按「事」排成一条时间线（或者单看关键决策），整理是服务端在后台做的。
//
// 页面状态（看事还是决策、勾了哪几个项目、展开了哪几件、搜什么、滚到哪）留在模块里：点任务跳走、
// 再按后退回来，还是原来的样子。项目那一档存 null = 「只看当前项目」，跟着侧栏换项目走。
const memory = {
  view: "events" as RetroViewKind,
  query: "",
  picked: null as string[] | null,
  open: [] as string[],
  scrollTop: 0,
};
const GLANCE_KEY = "navi:retro-glance";
const NARROW = 860;
const NO_DAYS: ReadonlySet<string> = new Set();

function isTextEntry(target: EventTarget | null): boolean {
  return target instanceof HTMLElement
    && (target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT");
}

export function RetroView({ projects, currentProjectId, tasks, onOpenTask, onSettings, notify }: {
  projects: ProjectView[];
  currentProjectId: string | null;
  tasks: TaskListItem[];
  onOpenTask: (taskId: string) => void;
  /** 去设置里换「回顾由谁整理」。 */
  onSettings: () => void;
  notify: (message: string) => void;
}) {
  const [view, setView] = useState(memory.view);
  const [query, setQuery] = useState(memory.query);
  const [pickedRaw, setPickedRaw] = useState<Set<string> | null>(() => memory.picked && new Set(memory.picked));
  const [openKeys, setOpenKeys] = useState(() => new Set(memory.open));
  // 搜索自动打开的那几件，被手动收起来的记在这里（换个搜索词就清掉）。
  const [shutKeys, setShutKeys] = useState<Set<string>>(() => new Set());
  const [glance, setGlance] = useState(() => window.localStorage.getItem(GLANCE_KEY) === "1");
  const [redoAsk, setRedoAsk] = useState<{ projectId: string; day: string } | null>(null);
  const [redoBusy, setRedoBusy] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const afterRender = useRef<"top" | "firstMark" | null>(null);
  const deferredQuery = useDeferredValue(query);
  const terms = useMemo(() => searchTerms(deferredQuery), [deferredQuery]);

  useEffect(() => {
    memory.view = view;
    memory.query = query;
    memory.picked = pickedRaw && [...pickedRaw];
    memory.open = [...openKeys];
  }, [openKeys, pickedRaw, query, view]);
  useEffect(() => { window.localStorage.setItem(GLANCE_KEY, glance ? "1" : "0"); }, [glance]);
  useLayoutEffect(() => { if (page.current) page.current.scrollTop = memory.scrollTop; }, []);

  // —— 项目 ——
  const projectRefs = useMemo(() => projects.map((project) => ({ id: project.id, name: project.name })), [projects]);
  // 勾过的项目后来被删了、或者看不见了：从选择里去掉（标签上的数、取数的范围都跟着它）；一个都不剩
  // 就回到「只看当前项目」。项目列表还没到手时（空的）不裁，免得开场一闪把选择清掉。
  const picked = useMemo<ReadonlySet<string>>(() => {
    const fallback = new Set(currentProjectId ? [currentProjectId] : projectRefs.map((project) => project.id));
    if (!pickedRaw) return fallback;
    if (!projectRefs.length) return pickedRaw;
    const known = new Set(projectRefs.map((project) => project.id));
    const kept = new Set([...pickedRaw].filter((id) => known.has(id)));
    return kept.size ? kept : fallback;
  }, [currentProjectId, pickedRaw, projectRefs]);
  const followsCurrent = pickedRaw === null || (projectRefs.length > 0 && ![...pickedRaw].some((id) => projectRefs.some((project) => project.id === id)));
  const multi = picked.size > 1;
  const pickedIds = useMemo(() => [...picked], [picked]);
  const nav = useRetroNavigation(page, glance, deferredQuery === query, [...picked].sort().join(","));
  const { active, spy, cancel: cancelJump, invalidate } = nav;
  // 页面上「定位到哪」只有一个说了算：跳到某一块（nav.jump）和「换了搜索词 / 视图 / 项目后回到顶上或
  // 第一处命中」（afterRender）互相顶掉，后来的那个作数。
  const navJump = nav.jump;
  const jump = useCallback((anchor: string, options?: JumpOptions) => {
    afterRender.current = null;
    return navJump(anchor, options);
  }, [navJump]);
  const [fetching, setFetching] = useState<{ id: number; title: string } | null>(null);
  // 正展开着的事：数据层刷新时据此留住正在看的（useRetroData 的 retainedOf），每次渲染更新。
  const reading = useRef<ReadonlySet<string>>(new Set());
  const data = useRetroData(pickedIds, deferredQuery, reading);
  const projectName = useMemo(() => {
    const names = new Map(projectRefs.map((project) => [project.id, project.name]));
    for (const ref of [...(data.events?.projects ?? []), ...(data.decisions?.projects ?? [])]) if (!names.has(ref.id)) names.set(ref.id, ref.name);
    return names;
  }, [data.decisions, data.events, projectRefs]);
  const tags = useMemo(() => new Map([...projectName].map(([id, name]) => [id, { id, name }])), [projectName]);
  const tagOf = (projectId: string) => (multi ? tags.get(projectId) ?? { id: projectId, name: "" } : null);

  // —— 数据 ——
  const items = useMemo(() => toItems(data.events?.events ?? []), [data.events]);
  const decisions = useMemo(() => sortDecisions(data.decisions?.decisions ?? []), [data.decisions]);
  const refs = useMemo(() => ({ ...data.events?.tasks, ...data.decisions?.tasks }), [data.decisions, data.events]);
  const taskInfo = useMemo(() => taskInfoLookup(tasks, refs), [refs, tasks]);
  // 搜索按卡片上实际摆出来的字找（任务名跟卡片同一个出处），口径跟服务端同一份（retroModel 的 eventText）。
  const texts = useMemo(() => new Map(items.map((item) => [item.key, eventText(item, taskInfo)])), [items, taskInfo]);

  const visibleItems = useMemo(() => items.filter((item) => {
    if (!picked.has(item.project)) return false;
    const text = texts.get(item.key);
    return !terms.length || (!!text && hitsAll(`${text.surface}\n${text.inside}`, terms));
  }), [items, picked, terms, texts]);
  const autoOpen = useMemo(() => new Set(visibleItems.filter((item) => {
    const text = texts.get(item.key);
    return !!text && opensForSearch(text.surface, text.inside, terms);
  }).map((item) => item.key)), [terms, texts, visibleItems]);
  const isOpen = useCallback((key: string) => openKeys.has(key) || (autoOpen.has(key) && !shutKeys.has(key)), [autoOpen, openKeys, shutKeys]);
  reading.current = new Set([...openKeys, ...[...autoOpen].filter((key) => !shutKeys.has(key))]);
  const visibleDecisions = useMemo(() => decisions.filter((decision) => picked.has(decision.project)
    && (!terms.length || hitsAll(decisionText(decision), terms))),
  [decisions, picked, terms]);
  const allOpen = visibleItems.length > 0 && visibleItems.every((item) => isOpen(item.key));
  const redoing = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const job of data.status?.redo ?? []) map.set(job.projectId, (map.get(job.projectId) ?? new Set()).add(job.day));
    return map;
  }, [data.status]);

  const glanceGroups = useMemo(() => groupByDay<GlanceEntry>(view === "decisions"
    ? visibleDecisions.map((decision) => ({ day: decision.day, value: {
      id: decision.id, anchor: decisionAnchor(decision.id), eventKey: null, day: decision.day, title: decision.decision,
      sub: decision.eventTitle ?? "", tone: decision.who,
    } }))
    : visibleItems.flatMap((item) => item.dayList.map((day) => ({ day, value: {
      id: `${item.key}:${day}`, anchor: dayAnchor(item.key, day), eventKey: item.key, day, title: item.title,
      sub: item.days[day]?.gist ?? "", tone: item.state,
    } })))), [view, visibleDecisions, visibleItems]);

  // —— 动作 ——
  // 卡片按 memo 跳过重画，所以开合的回调要稳定：判「现在开着没有」从 ref 取。
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  const toggle = useCallback((key: string) => {
    if (isOpenRef.current(key)) {
      setOpenKeys((current) => { const next = new Set(current); next.delete(key); return next; });
      setShutKeys((current) => new Set(current).add(key));
    } else {
      setOpenKeys((current) => new Set(current).add(key));
      setShutKeys((current) => { const next = new Set(current); next.delete(key); return next; });
    }
  }, []);
  const foldAll = () => {
    const top = contentTop(page.current) + 24;
    const anchor = [...(page.current?.querySelectorAll<HTMLElement>(".retro-event") ?? [])].find((element) => element.getBoundingClientRect().bottom > top);
    const keys = visibleItems.map((item) => item.key);
    setOpenKeys((current) => {
      const next = new Set(current);
      for (const key of keys) if (allOpen) next.delete(key); else next.add(key);
      return next;
    });
    setShutKeys(allOpen ? new Set(keys) : new Set());
    if (anchor?.dataset.retroAnchor) jump(anchor.dataset.retroAnchor, { flash: false });
  };
  const changeQuery = (next: string) => {
    invalidate();
    setQuery(next);
    setShutKeys(new Set());
    afterRender.current = "firstMark";
  };
  const changeView = (next: RetroViewKind) => {
    if (next === view) return;
    invalidate();
    setView(next);
    afterRender.current = query ? "firstMark" : "top";
  };
  const pick = (value: ProjectPick) => {
    invalidate();
    afterRender.current = "top";
    if (value === ":current") { setPickedRaw(null); return; }
    if (value === ":all") { setPickedRaw(new Set(projectRefs.map((project) => project.id))); return; }
    const next = new Set(picked);
    if (next.has(value)) { if (next.size > 1) next.delete(value); } else next.add(value);
    setPickedRaw(next.size === 1 && currentProjectId && next.has(currentProjectId) ? null : next);
  };
  const narrow = () => (root.current?.clientWidth ?? NARROW) < NARROW;
  // 跳到一件事的某一天：不管它跨几天，折着就先展开（那一天那一行展开了才有），再跳过去。
  const openAndJump = useCallback((key: string, day: string | null) => {
    setOpenKeys((current) => (current.has(key) ? current : new Set(current).add(key)));
    setShutKeys((current) => { if (!current.has(key)) return current; const next = new Set(current); next.delete(key); return next; });
    return jump(day ? dayAnchor(key, day) : eventAnchor(key), { fallback: eventAnchor(key) });
  }, [jump]);
  const jumpFromGlance = (entry: GlanceEntry) => {
    if (entry.eventKey) openAndJump(entry.eventKey, entry.day);
    else jump(entry.anchor);
    if (narrow()) setGlance(false);
  };
  // 从决策回到它出自的那件事：搜索清掉，切回事视图，展开并跳到那天（那件事没有那一天就跳到整件事）。
  // 决策只列勾中的项目，它出自的那件事也就在勾中的项目里；但列表可能截断，由数据层保证它进了
  // 清掉搜索后的那份列表（ensure，不在就取回来）。取回的这段时间工具栏上写着在取什么；跳转在那之前
  // 先排着。取不到时只有这次跳转还是当前那一次才撤掉、说一声 —— 被后来的跳转顶掉的就悄悄作罢。
  const ensure = data.ensure;
  const gotoEvent = useCallback((key: string, day: string, title: string) => {
    setQuery("");
    setShutKeys(new Set());
    setView("events");
    const ticket = openAndJump(key, day);
    ensure(key, ticket.signal, () => setFetching({ id: ticket.id, title }))
      .catch((error: unknown) => {
        if (ticket.signal.aborted || !cancelJump(ticket.id)) return;
        notify(error instanceof Error ? `没找到出自的那件事：${error.message}` : "没找到出自的那件事");
      })
      .finally(() => setFetching((now) => (now?.id === ticket.id ? null : now)));
  }, [cancelJump, ensure, notify, openAndJump]);
  const askRedo = useCallback((projectId: string, day: string) => setRedoAsk({ projectId, day }), []);
  const confirmRedo = async () => {
    if (!redoAsk) return;
    setRedoBusy(true);
    try {
      await data.redo(redoAsk.projectId, redoAsk.day);
      setRedoAsk(null);
    } catch (error) {
      notify(error instanceof Error ? `没排上：${error.message}` : "没排上重新整理");
    } finally {
      setRedoBusy(false);
    }
  };

  // 换了搜索词 / 视图 / 项目：搜索时滚到第一处命中，否则回到顶上。搜索词是延后生效的，等它追上再滚。
  useLayoutEffect(() => {
    const job = afterRender.current;
    const element = page.current;
    if (!job || !element || (job === "firstMark" && deferredQuery !== query)) return;
    afterRender.current = null;
    const mark = job === "firstMark" ? element.querySelector(".retro-sheet mark") : null;
    if (mark) mark.scrollIntoView({ block: "center" });
    else element.scrollTop = 0;
  });
  // 展开收起、数据换了：速览里亮哪一条重新算一次。
  useEffect(() => { if (glance) spy(); }, [glance, openKeys, spy, view, visibleDecisions, visibleItems]);

  const keys = useRef({ foldAll, view, glance });
  keys.current = { foldAll, view, glance };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      if (isTextEntry(event.target) || hasOpenLayer() || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const key = event.key.toLowerCase();
      if (event.key === "/") { event.preventDefault(); searchRef.current?.focus(); }
      else if (key === "d") { event.preventDefault(); setGlance((value) => !value); }
      else if (key === "e" && keys.current.view === "events") { event.preventDefault(); keys.current.foldAll(); }
      else if (event.key === "Escape" && keys.current.glance && narrow()) { event.preventDefault(); setGlance(false); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const events = view === "events";
  const listLength = events ? visibleItems.length : visibleDecisions.length;
  const axis = events ? axisDays(visibleItems, (item) => item.last) : axisDays(visibleDecisions, (decision) => decision.day);
  // 截断着搜更早的：服务端那份还没回来、或者没搜成，都要说出来 —— 列表这时只是最近 2000 件里筛出来的。
  const searchNote = !events ? null
    : data.search === "pending" ? "正在搜更早的…"
    : data.search === "failed" ? `更早的没搜成：${data.searchError}。眼下只在最近 2000 件里找了，会自己再试`
    : null;
  const empty = !data.loaded
    ? data.error ? `工作回顾读取失败：${data.error}` : "正在读取…"
    : searchNote ?? (terms.length ? "没找到"
      : events ? `${multi ? "这几个项目" : "这个项目"}里还没有回顾` : `${multi ? "这几个项目" : "这个项目"}里还没有提炼出决策`);
  const redoProject = redoAsk ? projectName.get(redoAsk.projectId) ?? "这个项目" : "";

  return (
    <div className={`retro${glance ? " is-glance" : ""}`} ref={root}>
      <RetroGlance open={glance} unit={events ? "件事" : "条决策"} groups={glanceGroups} active={active} terms={terms} onJump={jumpFromGlance} onClose={() => setGlance(false)} />
      <div className="retro-page" ref={page} onScroll={(event) => { memory.scrollTop = event.currentTarget.scrollTop; }}>
        <RetroToolbar
          view={view}
          onView={changeView}
          glance={glance}
          onGlance={() => setGlance((value) => !value)}
          query={query}
          onQuery={changeQuery}
          searchRef={searchRef}
          count={terms.length ? listLength : null}
          allOpen={allOpen}
          onFoldAll={foldAll}
          status={data.status}
          statusError={data.statusError}
          stale={!data.loaded ? null
            : data.error ? `${data.errorPartial ? "之前看着的几件没刷新上" : "刷新没成功"}：${data.error}`
            : data.search === "stale" ? `${data.searchErrorPartial ? "之前看着的几件没刷新上" : "重搜更早的事没成功"}：${data.searchError}`
            : data.statusError && data.status ? `整理进度没刷新上：${data.statusError}` : null}
          fetching={fetching?.title ?? null}
          onSettings={onSettings}
          notify={notify}
          picker={{ projects: projectRefs, currentId: currentProjectId, picked, followsCurrent, onPick: pick }}
        />
        <article className="retro-sheet">
          {listLength === 0 && <div className="retro-none">{empty}</div>}
          {events
            ? visibleItems.map((item, index) => (
              <div className="retro-row" key={item.key}>
                <When day={axis[index] ?? null} />
                <RetroEventCard
                  item={item}
                  open={isOpen(item.key)}
                  terms={terms}
                  project={tagOf(item.project)}
                  taskInfo={taskInfo}
                  redoing={redoing.get(item.project) ?? NO_DAYS}
                  onToggle={toggle}
                  onOpenTask={onOpenTask}
                  onRedo={askRedo}
                />
              </div>
            ))
            : visibleDecisions.map((decision, index) => (
              <div className="retro-row" key={decision.id}>
                <When day={axis[index] ?? null} />
                <RetroDecisionCard
                  decision={decision}
                  eventTitle={decision.eventTitle}
                  terms={terms}
                  project={tagOf(decision.project)}
                  taskInfo={taskInfo}
                  onGoto={gotoEvent}
                  onOpenTask={onOpenTask}
                />
              </div>
            ))}
          {listLength > 0 && searchNote && <div className="retro-none">{searchNote}</div>}
          {events && data.loaded && data.truncated && !searchNote && (
            <div className="retro-none">{terms.length ? "命中的太多，只列出了最近 2000 件，再加个词缩小范围" : "只列出了最近 2000 件事，更早的用搜索找"}</div>
          )}
        </article>
      </div>
      {redoAsk && (
        <ConfirmDialog
          title={`重新整理 ${monthDay(redoAsk.day)}？`}
          message={`${redoProject}这一天整理出的经过和决策会先清掉，再按那天的原始回合重新整理一遍。整理要几分钟，期间这一天会暂时缺一块，整理完自动补上。`}
          confirmLabel="重新整理"
          busy={redoBusy}
          onConfirm={() => { void confirmRedo(); }}
          onClose={() => setRedoAsk(null)}
        />
      )}
    </div>
  );
}

// 左边那条细轴：这一条最近一次动静是哪天，和上一条同一天就空着。
function When({ day }: { day: string | null }) {
  return <div className="retro-when">{day && <><b>{monthDay(day)}</b>{relativeDay(day)}</>}</div>;
}
