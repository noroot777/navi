import { useCallback, useEffect, useRef, useState } from "react";
import type { RetroDecisionsResult, RetroEventsResult, RetroStatus } from "@navi/shared/retro";
import { catchUpAbortKind } from "../lib/catchUp.ts";
import { useServerEvents } from "../lib/events.ts";
import { useCatchUp, useCatchUpLink } from "../lib/useCatchUp.ts";
import { retroApi } from "./retroApi.ts";

// 工作回顾页的数据：勾中那几个项目的事和决策，外加整理进度。
//
// **只取勾中的项目**：服务端一次最多给 2000 件事（最近的在前），取全部再在页面上筛的话，别的项目
// 一多，当前项目的事就被挤出那 2000 件，页面却说「还没有回顾」。勾中的项目自己也可能超过 2000 件
// （截断时 truncated = true）：这时页面上的搜索只能筛到手的那部分，所以有搜索词时再按同样的项目
// 带上搜索词让服务端筛一遍（它在截断之前筛，口径跟页面同一份），拿那份当列表。没截断就不必：
// 到手的就是全部，页面上就地筛和服务端筛是同一个结果，还省掉每敲一个字一次往返。
//
// **每份数据都认它属于哪组项目（scope）、哪个搜索词**：换了项目，上一组的快照不拿出来冒充这一组
// （页面写「正在读取」或者读取失败的原因）；读取和搜索各自记着最近一次失败在哪组项目、哪个词上，
// 有旧的就照旧画、同时说一声没刷新上，没有就把失败原因写出来 —— 不拿「还没结果」顶替「失败了」。
//
// **决策出自的那件事不靠列表查**：决策自己带着那件事的标题。要跳过去时（ensure），判「它在不在」认的是
// 这组项目的基础列表 —— 跳过去要清掉搜索词，清掉之后页面用的就是它；搜索结果里有不算数。不在
// （早到被截掉了）就按 key 单独取回来，取到了才记在这组项目上（pinned），之后每次重读都一起带上；
// 重读时那几件没取成，就留着手上的旧样子，不让它们拖住整份重读。取回有时限，也跟着那一次跳转
// 一起作废（调用方给的 signal）。
//
// 服务端说「某个项目的回顾变了」（retro.updated）而它在勾中的项目里，就重读；整理进度变了
// （retro.status）只重读进度。读取都走追平层（lib/useCatchUp.ts）：整理时一批一发，连着来的几发
// 并成一次；断线重连再对一遍账；换了项目，上一组项目在途的那一发当场作废。重读只换数据，展开了
// 哪几件、滚到哪儿是页面自己的状态。
//
// 事和决策是两个接口、两次读，不是同一份快照：读事之后、读决策之前恰好合并了一件事的话，某条决策
// 的「出自」这一拍跳过去找不到那件事，合并发出的 retro.updated 随后再读一遍就对上了。
//
// 进度只认 GET /retro/status 那一条读：「先处理掉」「重新整理」的回执也带进度，但它们跟读取并行，
// 谁后到谁赢会把较新的进度盖回去，所以它们只是触发一次读。
//
// 打开页面先「先处理掉」一次：还没整理的回合不等任务空闲、现在就整理。
export type RetroSnapshot = { scope: string; events: RetroEventsResult; decisions: RetroDecisionsResult };
type Found = { key: string; events: RetroEventsResult };
type Failure = { key: string; message: string };
/** 截断着在搜时，服务端那份搜索结果的状态：没在搜 / 还没回来 / 回来了 / 回来过但最近一次重搜失败 / 失败了、手上没有。 */
export type RetroSearchState = "off" | "pending" | "done" | "stale" | "failed";

// 上一次读到的留在模块里：从任务跳回来时页面重新挂上，先拿它画出来、滚回原处，再在背后重读。
// 搜索结果也留：截断着搜到的旧事项正是滚到下面去看的那些，没有它们页面高度不够、滚不回原处。
const last: { base: RetroSnapshot | null; found: Found | null; status: RetroStatus | null } = { base: null, found: null, status: null };
// 按 key 取回来的事，按项目组记着。
const pinned = new Map<string, Set<string>>();
const SEARCH_DEBOUNCE_MS = 300;
const ENSURE_TIMEOUT_MS = 15_000;
const EMPTY_EVENTS: RetroEventsResult = { projects: [], events: [], truncated: false, tasks: {} };
const EMPTY_DECISIONS: RetroDecisionsResult = { projects: [], decisions: [], tasks: {} };

const messageOf = (reason: unknown, fallback: string) => (reason instanceof Error && reason.message ? reason.message : fallback);
function withEvents(into: RetroEventsResult, extra: RetroEventsResult): RetroEventsResult {
  const have = new Set(into.events.map((event) => event.key));
  const more = extra.events.filter((event) => !have.has(event.key));
  return more.length ? { ...into, events: [...into.events, ...more], tasks: { ...into.tasks, ...extra.tasks } } : into;
}

export function useRetroData(projectIds: readonly string[], query: string) {
  const scope = [...projectIds].sort().join(",");
  const [base, setBase] = useState(last.base);
  const [status, setStatus] = useState(last.status);
  const [readFailure, setReadFailure] = useState<Failure | null>(null);
  const [found, setFound] = useState(last.found);
  const [searchFailure, setSearchFailure] = useState<Failure | null>(null);
  const currentRef = useRef<RetroSnapshot | null>(null);
  useEffect(() => { last.base = base; }, [base]);
  useEffect(() => { last.found = found; }, [found]);

  const read = useCallback(async (signal: AbortSignal): Promise<boolean> => {
    const ids = scope ? scope.split(",") : [];
    try {
      const [events, decisions] = ids.length
        ? await Promise.all([retroApi.events(ids, {}, signal), retroApi.decisions(ids, signal)])
        : [EMPTY_EVENTS, EMPTY_DECISIONS];
      const have = new Set(events.events.map((event) => event.key));
      const extra = [...(pinned.get(scope) ?? [])].filter((key) => !have.has(key));
      let fetched: RetroEventsResult | null = null;
      if (extra.length) {
        try {
          fetched = await retroApi.events(ids, { keys: extra }, signal);
        } catch (reason) {
          if (catchUpAbortKind(signal, reason) === "stale") throw reason;
        }
      }
      // 取回成功却没有的那几件已经不在了（被并掉），不再带；没取成的留手上的旧样子。
      if (fetched) {
        const back = new Set(fetched.events.map((event) => event.key));
        for (const key of extra) if (!back.has(key)) pinned.get(scope)?.delete(key);
      }
      const withPinned = fetched ? withEvents(events, fetched) : events;
      setBase((now) => {
        const keep = !fetched && now?.scope === scope ? now.events.events.filter((event) => extra.includes(event.key)) : [];
        const all = keep.length ? withEvents(withPinned, { ...EMPTY_EVENTS, events: keep, tasks: now!.events.tasks }) : withPinned;
        return { scope, events: all, decisions };
      });
      setReadFailure(null);
      return true;
    } catch (reason) {
      if (catchUpAbortKind(signal, reason) === "stale") return false;
      setReadFailure({ key: scope, message: messageOf(reason, "工作回顾读取失败") });
      return false;
    }
  }, [scope]);
  const content = useCatchUp(read, scope);

  // 截断了才需要服务端帮着搜；搜索词停 300ms 再发。
  const q = query.trim();
  const [settled, setSettled] = useState(q);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(q), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [q]);
  const current = base?.scope === scope ? base : null;
  currentRef.current = current;
  const truncated = !!current?.events.truncated;
  const searchKey = truncated && settled ? `${scope}\n${settled}` : "";
  const search = useCallback(async (signal: AbortSignal): Promise<boolean> => {
    if (!searchKey) return true;
    const [ids, term] = searchKey.split("\n");
    try {
      const events = await retroApi.events(ids!.split(","), { q: term }, signal);
      setFound({ key: searchKey, events });
      setSearchFailure(null);
      return true;
    } catch (reason) {
      if (catchUpAbortKind(signal, reason) === "stale") return false;
      setSearchFailure({ key: searchKey, message: messageOf(reason, "搜索失败") });
      return false;
    }
  }, [searchKey]);
  const finder = useCatchUp(search, searchKey);

  const readStatus = useCallback(async (signal: AbortSignal): Promise<boolean> => {
    try {
      const next = await retroApi.status(signal);
      last.status = next;
      setStatus(next);
      return true;
    } catch {
      return false;
    }
  }, []);
  const progress = useCatchUp(readStatus);

  const connected = useServerEvents((event) => {
    if (event.type === "retro.updated" && scope.split(",").includes(event.projectId)) {
      void content.run();
      void finder.run();
    } else if (event.type === "retro.status") void progress.run();
  });
  useCatchUpLink(content, connected);
  useCatchUpLink(finder, connected);
  useCatchUpLink(progress, connected);
  useEffect(() => { void content.run(); }, [content]);
  useEffect(() => { void finder.run(); }, [finder]);
  useEffect(() => {
    retroApi.flush().catch(() => {}).finally(() => { void progress.run(); });
  }, [progress]);

  const redo = useCallback(async (projectId: string, day: string) => {
    try {
      await retroApi.redo(projectId, day);
    } finally {
      void progress.run();
    }
  }, [progress]);

  // 保证一件事在这组项目的基础列表里：在就直接回，不在就按 key 取回来并进去。取不到（已经不在了）、
  // 超时、失败都抛出去；signal 断了（那次跳转作废）就掐断请求。真要去取时先叫一声 onFetch。
  const ensure = useCallback(async (key: string, signal: AbortSignal, onFetch?: () => void) => {
    if (currentRef.current?.events.events.some((event) => event.key === key)) return;
    if (!scope) throw new Error("没勾项目");
    onFetch?.();
    const controller = new AbortController();
    const stop = () => controller.abort();
    const timer = window.setTimeout(stop, ENSURE_TIMEOUT_MS);
    signal.addEventListener("abort", stop);
    try {
      const extra = await retroApi.events(scope.split(","), { keys: [key] }, controller.signal);
      if (!extra.events.length) throw new Error("那件事已经不在了（可能被并进了别的事）");
      pinned.set(scope, (pinned.get(scope) ?? new Set<string>()).add(key));
      setBase((now) => (now?.scope === scope ? { ...now, events: withEvents(now.events, extra) } : now));
    } catch (reason) {
      if (controller.signal.aborted && !signal.aborted) throw new Error(`取了 ${ENSURE_TIMEOUT_MS / 1000} 秒还没取回来`);
      throw reason;
    } finally {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }, [scope]);

  // 截断着、又在搜：列表用服务端按搜索词筛过的那份；那份还没回来时先用到手的（页面上照样就地筛）。
  const liveKey = truncated && q ? `${scope}\n${q}` : "";
  const searched = liveKey && found?.key === liveKey ? found.events : null;
  const searchError = liveKey && searchFailure?.key === liveKey ? searchFailure.message : null;
  const searchState: RetroSearchState = !liveKey ? "off" : searched ? (searchError ? "stale" : "done") : searchError ? "failed" : "pending";
  return {
    events: searched ?? current?.events ?? null,
    decisions: current?.decisions ?? null,
    status,
    /** 这组项目读到过：没读到过时页面写「正在读取」或读取失败的原因。 */
    loaded: !!current,
    /** 这组项目最近一次读取失败的原因（读到过就是「页面上的是旧的」，没读到过就是「读不出来」）。 */
    error: readFailure?.key === scope ? readFailure.message : null,
    /** 列表是不是只列了一部分（服务端截断）。 */
    truncated: searched ? searched.truncated : truncated,
    search: searchState,
    /** 这个词最近一次服务端搜索失败的原因。 */
    searchError,
    redo,
    ensure,
  };
}
