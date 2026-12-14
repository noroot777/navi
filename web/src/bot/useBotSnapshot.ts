import { useCallback, useEffect, useRef, useState } from "react";
import type { ServerEvent } from "@navi/shared";
import { useServerEvents } from "../lib/events.ts";
import { useCatchUp, useCatchUpLink } from "../lib/useCatchUp.ts";

// Bot 页面上每一份「从服务端读来、又会被写入和事件改掉」的数据（对话任务、派过的任务、最后一句、记忆、记忆历史、
// 定时）都走这一份：首读、断线重连、失败重试交给追平层（lib/useCatchUp.ts），这里补上它没管的那一条 ——
//
// **读得晚回来，不等于读到的更新。** 一趟读出门之后，本页写入落了地、或者来了一条说「它变了」的事件，这一趟读到的
// 就可能是那之前的样子，晚到也不许盖上去（不然刚存好的记忆、刚开始的回答又被盖回旧样子）。所以每趟读出门时记下
// 「变动计数」，回来时计数动过就作废；那一下变动自己已经让追平记了欠账，紧跟着再读一趟。
//
// 写入的回执同样只是「那一刻」的样子：先摆上（人刚点完就该看到），再读一趟对齐 —— 两个写撞在一起、或者回执和事件
// 先后颠倒时，最后落下的总是之后读到的那一份。
//
// 不变量只有一条：**每一次作废都跟着一趟读**，没有例外。事件自带的载荷哪怕能直接改到手上那一份上（先摆上，人看得
// 快），也照样再读一趟 —— 被它作废的那趟读里可能装着它没带的东西（task.status 只带状态和时刻：断线期间改过的
// 执行器、模型就只在重连那趟读里），只摆载荷不补读，那些就永远补不回来了。哪类事件「够完整、可以免读」不在这里判。

/** 一条事件对这份数据意味着什么：要重读；先把事件自带的载荷改到手上那一份上、再重读；跟它无关。 */
export type SnapshotEffect<T> = "reread" | ((current: T) => T) | null;

export interface BotSnapshot<T> {
  /** 读到过的那一份；换了身份、还没读到时是 null。 */
  value: T | null;
  /** 本页写入的回执：先摆上，再读一趟对齐。 */
  commit: (value: T) => void;
  /** 人正等着（点了「加载更早」这类）：现在就读一趟。 */
  reread: () => Promise<void>;
}

export function useBotSnapshot<T>(
  /** 这份数据属于谁：一变就是新的一份，旧身份的回执和读取都落不下来。 */
  identity: string,
  load: (signal: AbortSignal) => Promise<T>,
  onEvent: (event: ServerEvent) => SnapshotEffect<T>,
): BotSnapshot<T> {
  const [state, setState] = useState<{ identity: string; value: T } | null>(null);
  const changes = useRef(0);
  const live = useRef({ identity, load, onEvent });
  live.current = { identity, load, onEvent };
  const loaded = state?.identity === identity;

  const refetch = useCallback(async (signal: AbortSignal) => {
    const started = changes.current;
    const owner = live.current.identity;
    try {
      const value = await live.current.load(signal);
      if (signal.aborted) return false;
      // 读的路上有更新的事实落了地：这一份生成得更早，作废；欠着的那一趟紧跟着出门。
      if (changes.current !== started || live.current.identity !== owner) return true;
      setState({ identity: owner, value });
      return true;
    } catch {
      return false;
    }
  }, []);
  const catchUp = useCatchUp(refetch, identity);
  useEffect(() => { void catchUp.run(); }, [catchUp]);

  const apply = useCallback((update: (current: T) => T) => {
    changes.current += 1;
    const owner = live.current.identity;
    setState((current) => current?.identity === owner ? { identity: owner, value: update(current.value) } : current);
  }, []);
  const connected = useServerEvents(useCallback((event: ServerEvent) => {
    const effect = live.current.onEvent(event);
    if (!effect) return;
    if (effect === "reread") changes.current += 1;
    else apply(effect);
    void catchUp.run();
  }, [apply, catchUp]));
  useCatchUpLink(catchUp, connected);

  const commit = useCallback((value: T) => {
    changes.current += 1;
    setState({ identity: live.current.identity, value });
    void catchUp.run();
  }, [catchUp]);

  return { value: loaded ? state.value : null, commit, reread: catchUp.runNow };
}
