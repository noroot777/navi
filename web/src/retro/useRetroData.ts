import { useCallback, useEffect, useState } from "react";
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
// 带上搜索词让服务端筛一遍（它在截断之前筛），拿那份当列表。没截断就不必：到手的就是全部，
// 页面上就地筛和服务端筛是同一个结果，还省掉每敲一个字一次往返。
//
// 服务端说「某个项目的回顾变了」（retro.updated）而它在勾中的项目里，就重读；整理进度变了
// （retro.status）只重读进度。读取都走追平层（lib/useCatchUp.ts）：整理时一批一发，连着来的几发
// 并成一次；断线重连再对一遍账；换了项目，上一组项目在途的那一发当场作废。重读只换数据，展开了
// 哪几件、滚到哪儿是页面自己的状态。
//
// 事和决策是两个接口、两次读，不是同一份快照：读事之后、读决策之前恰好合并了一件事的话，某条决策
// 的「出自」这一拍找不到那件事（不画链接），合并发出的 retro.updated 随后再读一遍就对上了。
//
// 进度只认 GET /retro/status 那一条读：「先处理掉」「重新整理」的回执也带进度，但它们跟读取并行，
// 谁后到谁赢会把较新的进度盖回去，所以它们只是触发一次读。
//
// 打开页面先「先处理掉」一次：还没整理的回合不等任务空闲、现在就整理。
export type RetroSnapshot = { scope: string; events: RetroEventsResult; decisions: RetroDecisionsResult };

// 上一次读到的留在模块里：从任务跳回来时页面重新挂上，先拿它画出来、滚回原处，再在背后重读。
const last: { base: RetroSnapshot | null; status: RetroStatus | null } = { base: null, status: null };
const SEARCH_DEBOUNCE_MS = 300;
const EMPTY_EVENTS: RetroEventsResult = { projects: [], events: [], truncated: false, tasks: {} };
const EMPTY_DECISIONS: RetroDecisionsResult = { projects: [], decisions: [], tasks: {} };

export function useRetroData(projectIds: readonly string[], query: string) {
  const scope = [...projectIds].sort().join(",");
  const [base, setBase] = useState(last.base);
  const [status, setStatus] = useState(last.status);
  const [error, setError] = useState<string | null>(null);
  const [found, setFound] = useState<{ key: string; events: RetroEventsResult } | null>(null);

  const read = useCallback(async (signal: AbortSignal): Promise<boolean> => {
    const ids = scope ? scope.split(",") : [];
    try {
      const [events, decisions] = ids.length
        ? await Promise.all([retroApi.events(ids, undefined, signal), retroApi.decisions(ids, signal)])
        : [EMPTY_EVENTS, EMPTY_DECISIONS];
      const next = { scope, events, decisions };
      last.base = next;
      setBase(next);
      setError(null);
      return true;
    } catch (reason) {
      if (catchUpAbortKind(signal, reason) === "stale") return false;
      setError(reason instanceof Error ? reason.message : "工作回顾读取失败");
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
  const loaded = base?.scope === scope;
  const truncated = loaded && base.events.truncated;
  const searchKey = truncated && settled ? `${scope}\n${settled}` : "";
  const search = useCallback(async (signal: AbortSignal): Promise<boolean> => {
    if (!searchKey) return true;
    const [ids, term] = searchKey.split("\n");
    try {
      setFound({ key: searchKey, events: await retroApi.events(ids!.split(","), term, signal) });
      return true;
    } catch {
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

  // 截断着、又在搜：列表用服务端按搜索词筛过的那份；那份还没回来时先用到手的（页面上照样就地筛）。
  const searched = truncated && q && found?.key === `${scope}\n${q}` ? found.events : null;
  return {
    events: searched ?? base?.events ?? null,
    decisions: base?.decisions ?? null,
    status,
    /** 这组项目读到过：没读到过时页面写「正在读取」或读取失败的原因。 */
    loaded,
    /** 读到过，但最近一次重读失败：页面上的是旧的。 */
    error,
    /** 列表是不是只列了一部分（服务端截断）。 */
    truncated: searched ? searched.truncated : truncated,
    /** 截断着在搜、服务端那份还没回来。 */
    searching: !!(truncated && q && !searched),
    redo,
  };
}
