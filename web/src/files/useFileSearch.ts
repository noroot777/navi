import { useCallback, useEffect, useState } from "react";
import { api, type FileContentHit, type FileSearchHit } from "../lib/api.ts";
import { subscribeFileTree } from "./fileModel.ts";

const NAME_DEBOUNCE_MS = 120;
/** 搜内容要把整个工作区扫一遍，多等一会儿，别每个字都扫。 */
const CONTENT_DEBOUNCE_MS = 250;

export interface FileQuery {
  mode: "name" | "content";
  needle: string;
}

/** `?` 开头是搜内容。全角的也认：中文输入法下敲出来的就是它。 */
export function parseFileQuery(raw: string): FileQuery {
  const text = raw.trim();
  return /^[?？]/.test(text)
    ? { mode: "content", needle: text.slice(1).trim() }
    : { mode: "name", needle: text };
}

/** `more` = 没列全。 */
export type FileSearchResult = { key: string; needle: string; more: boolean } & (
  | { mode: "name"; hits: FileSearchHit[] }
  | { mode: "content"; files: FileContentHit[] }
);

interface Remembered {
  raw: string;
  showIgnored: boolean;
  result: FileSearchResult | null;
  scrollTop: number;
}

/**
 * 每个任务搜到哪儿了。点开一条结果，面板就切到「查看」那一格，文件这一格随之卸载；回来
 * 要接着看下一条，所以查询、结果和滚动位置得活过这一趟。
 */
const remembered = new Map<string, Remembered>();

export function rememberedSearch(taskId: string): Remembered {
  let entry = remembered.get(taskId);
  if (!entry) {
    entry = { raw: "", showIgnored: false, result: null, scrollTop: 0 };
    remembered.set(taskId, entry);
  }
  return entry;
}

/**
 * 文件面板的搜索。组件按 taskId 重挂，所以这里不处理换任务。
 *
 * `result` 连着它是哪次查询的一起存：新结果还在路上时屏幕上留着上一批（不闪），但
 * `settled` 是 false，回车不能打开它们。
 */
export function useFileSearch(taskId: string) {
  const memory = rememberedSearch(taskId);
  const [raw, setRaw] = useState(memory.raw);
  const [showIgnored, setShowIgnored] = useState(memory.showIgnored);
  const [result, setResult] = useState(memory.result);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  // 要求过几次「重新读」、结果跟上了几次。没跟上时屏幕上的是旧的，这一趟也不许吃服务端缓存。
  const [round, setRound] = useState(0);
  const [doneRound, setDoneRound] = useState(0);

  const { mode, needle } = parseFileQuery(raw);
  const active = needle !== "";
  const key = `${mode}|${showIgnored}|${needle}`;

  useEffect(() => { Object.assign(memory, { raw, showIgnored, result }); }, [memory, raw, showIgnored, result]);

  useEffect(() => {
    if (!active) {
      setResult(null);
      setFailure(null);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        const next: FileSearchResult = mode === "name"
          ? await api.searchTaskTree(taskId, needle, { ignored: showIgnored, refresh: round !== doneRound }, signal)
            .then((found) => ({ key, needle, mode, hits: found.hits, more: found.more === true || found.truncated }))
          : await api.searchTaskFileContents(taskId, needle, showIgnored, signal)
            .then((found) => ({ key, needle, mode, files: found.files, more: found.truncated }));
        if (signal.aborted) return;
        setResult(next);
        setDoneRound(round);
        setFailure(null);
      } catch (reason) {
        // 中止不是失败：又敲了一个字，这一趟本来就作废。
        if (!signal.aborted) setFailure({ key, message: reason instanceof Error ? reason.message : String(reason) });
      }
    }, mode === "name" ? NAME_DEBOUNCE_MS : CONTENT_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // doneRound 不进依赖：它是这一趟的结果，进来就会自己把自己再叫一遍。
  }, [active, key, mode, needle, round, showIgnored, taskId]);

  const rerun = useCallback(() => setRound((current) => current + 1), []);
  useEffect(() => subscribeFileTree(taskId, rerun), [rerun, taskId]);

  const error = active && failure?.key === key ? failure.message : null;
  return {
    memory,
    raw,
    setRaw,
    mode,
    needle,
    active,
    showIgnored,
    setShowIgnored,
    result: active && !error && result?.mode === mode ? result : null,
    settled: result?.key === key && round === doneRound,
    error,
    /** 同一个查询再搜一遍（面板头上那颗刷新）。 */
    rerun,
  };
}

export type FileSearch = ReturnType<typeof useFileSearch>;
