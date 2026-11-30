import { useCallback, useEffect, useState } from "react";
import type { RetroDecisionsResult, RetroEventsResult, RetroStatus } from "@navi/shared/retro";
import { catchUpAbortKind } from "../lib/catchUp.ts";
import { useServerEvents } from "../lib/events.ts";
import { useCatchUp, useCatchUpLink } from "../lib/useCatchUp.ts";
import { retroApi } from "./retroApi.ts";

// 工作回顾页的数据：事、决策、整理进度三份。
//
// 事和决策一起读、一起换（决策「出自哪件事」要在事里找得到，分两拍换会有一拍对不上）。服务端说
// 「这个项目的回顾变了」（retro.updated）就整份重读，整理进度变了（retro.status）只重读进度。
// 两份都走追平层（lib/useCatchUp.ts）：整理时 retro.updated 一批一发，连着来的几发并成一次读；断线
// 重连再对一遍账。重读只换数据，页面上展开了哪几件、滚到哪儿都是页面自己的状态，不受影响。
//
// 打开页面先「先处理掉」一次：还没整理的回合不等任务空闲、现在就整理，看到的就是补齐之后的样子。
//
// 上一次读到的留在模块里：从任务跳回来时页面重新挂上，先拿它画出来、滚回原处，再在背后重读。
const last: { events: RetroEventsResult | null; decisions: RetroDecisionsResult | null; status: RetroStatus | null } = {
  events: null, decisions: null, status: null,
};

export function useRetroData() {
  const [events, setEvents] = useState(last.events);
  const [decisions, setDecisions] = useState(last.decisions);
  const [status, setStatusState] = useState(last.status);
  const setStatus = useCallback((next: RetroStatus) => { last.status = next; setStatusState(next); }, []);
  const [error, setError] = useState<string | null>(null);

  const read = useCallback(async (signal: AbortSignal): Promise<boolean> => {
    try {
      const [nextEvents, nextDecisions] = await Promise.all([retroApi.events(signal), retroApi.decisions(signal)]);
      last.events = nextEvents;
      last.decisions = nextDecisions;
      setEvents(nextEvents);
      setDecisions(nextDecisions);
      setError(null);
      return true;
    } catch (reason) {
      if (catchUpAbortKind(signal, reason) === "stale") return false;
      setError(reason instanceof Error ? reason.message : "工作回顾读取失败");
      return false;
    }
  }, []);
  const readStatus = useCallback(async (signal: AbortSignal): Promise<boolean> => {
    try {
      setStatus(await retroApi.status(signal));
      return true;
    } catch {
      return false;
    }
  }, [setStatus]);
  const content = useCatchUp(read);
  const progress = useCatchUp(readStatus);
  const connected = useServerEvents((event) => {
    if (event.type === "retro.updated") void content.run();
    else if (event.type === "retro.status") void progress.run();
  });
  useCatchUpLink(content, connected);
  useCatchUpLink(progress, connected);
  useEffect(() => { void content.run(); }, [content]);
  useEffect(() => {
    retroApi.flush().then(setStatus).catch(() => { void progress.run(); });
  }, [progress, setStatus]);

  const redo = useCallback(async (projectId: string, day: string) => {
    setStatus(await retroApi.redo(projectId, day));
  }, [setStatus]);

  return { events, decisions, status, error, loaded: events !== null && decisions !== null, redo };
}
