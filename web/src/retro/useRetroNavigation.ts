import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

// 时间线上的「跳过去」和「速览跟着亮」。
//
// 跳：要跳的那一块往往这一刻还不在页面上（跨天的事折着，那天那一行要先展开才有；从决策跳回来
// 还得先切回事视图，那件事甚至还得先从服务端取回来）。所以只记下「要跳到哪」，等哪一轮渲染把它
// 落到页面上再滚过去、闪一下。
//
// 「落到页面上」还得是落在跳转之后该用的那份列表上：搜索词是延后生效的（useDeferredValue），清掉
// 搜索词后的头一两轮渲染里列表还是搜索结果，目标碰巧也在里面，这时跳了，下一轮列表一换就跳空了。
// 所以页面说「还没追上」（settled = false）时只等着，不跳。
//
// 每次跳都是一次独立的「跳转」，有自己的编号和 AbortSignal：新的一次跳转、换视图 / 搜索词（invalidate）、
// 这组项目变了（scope：页面上勾的、侧栏换项目带进来的都算）、离开页面，都让上一次作废 —— 它的 signal 断掉，为它在途的取回随之掐断，它的失败
// 也不再能撤掉别人的跳转、弹别人的提示（cancel 要报上编号，不是当前这一次就什么都不做）。跳到了
// 也算这一次结束。
//
// 跟着亮：速览开着时，按时间线顶上正看着的是哪一块，亮出速览里对应那一条。展开着的跨天的事按它
// 每天那一行算；折着的跨天事没有每天那一行，速览里它那几天都算它（判据在 RetroGlance）。
//
// 「顶上」是吸顶工具栏的下沿，不是滚动区的上沿：工具栏窄了会折成两三行，高度跟着变（切视图时
// 多出、少掉「全部展开」就可能多一行）。跳过去时留出的空（CSS 的 scroll-margin-top 读 --retro-bar-h）、
// 跟着亮、全部展开 / 折叠后停在哪，都按工具栏眼下的实际高度：滚之前在同一次布局里先量一遍再滚，
// 不等 ResizeObserver 事后补 —— 它补的时候滚动已经做完了。ResizeObserver 只管「没在跳、工具栏自己
// 变了」那种：更新变量，速览开着就重新亮一次。
export type JumpOptions = {
  flash?: boolean;
  block?: ScrollLogicalPosition;
  /** 要跳的那一块不在（比如那件事没有那一天）时退而跳到这一块。 */
  fallback?: string;
};

// 正看着的那一块：顶端越过工具栏下沿这么多就算翻到它了。
const SPY_SLACK = 34;

/** 时间线可见部分的上沿（视口坐标）：吸顶工具栏的下沿。 */
export function contentTop(page: HTMLElement | null): number {
  const bar = page?.querySelector<HTMLElement>(".retro-bar");
  return bar ? bar.getBoundingClientRect().bottom : (page?.getBoundingClientRect().top ?? 0);
}

/** 把工具栏眼下的高度写进 --retro-bar-h（读 offsetHeight 会当场排版，量到的就是这一次的）。 */
function measureBar(page: HTMLElement) {
  const bar = page.querySelector<HTMLElement>(".retro-bar");
  if (bar) page.style.setProperty("--retro-bar-h", `${bar.offsetHeight}px`);
}

export function findAnchor(page: HTMLElement | null, anchor: string): HTMLElement | null {
  return page?.querySelector<HTMLElement>(`[data-retro-anchor="${CSS.escape(anchor)}"]`) ?? null;
}

function flash(element: Element | null) {
  if (!element) return;
  element.classList.remove("is-flash");
  void (element as HTMLElement).offsetWidth;
  element.classList.add("is-flash");
}

// 展开着的跨天事：块本身的那一格算到它第一天那一行上（速览里没有「整件事」那一条）。
function anchorOf(element: HTMLElement): string | undefined {
  if (element.classList.contains("retro-event")) {
    const first = element.querySelector<HTMLElement>(".retro-dayline");
    if (first) return first.dataset.retroAnchor;
  }
  return element.dataset.retroAnchor;
}

/** 一次跳转：编号用来认它还是不是当前这一次，signal 在它作废或跳到时断掉。 */
export type JumpTicket = { id: number; signal: AbortSignal };

export function useRetroNavigation(page: RefObject<HTMLDivElement | null>, glance: boolean, settled: boolean, scope: string) {
  const [active, setActive] = useState<string | null>(null);
  const pending = useRef<{ id: number; anchor: string; options: JumpOptions; controller: AbortController } | null>(null);
  const seq = useRef(0);
  const [tick, setTick] = useState(0);

  const settle = useCallback(() => {
    pending.current?.controller.abort();
    pending.current = null;
  }, []);

  const jump = useCallback((anchor: string, options: JumpOptions = {}): JumpTicket => {
    settle();
    const controller = new AbortController();
    const id = ++seq.current;
    pending.current = { id, anchor, options, controller };
    setTick((value) => value + 1);
    return { id, signal: controller.signal };
  }, [settle]);

  /** 撤掉编号为 id 的那次跳转；它已经不是当前这一次（被顶掉、已作废、已跳到）就返回 false、什么都不做。 */
  const cancel = useCallback((id: number) => {
    if (pending.current?.id !== id) return false;
    settle();
    return true;
  }, [settle]);

  // 换了项目组、离开页面：上一次跳转作废。用 layout 的清理，赶在新一组的这一轮去找目标之前。
  useLayoutEffect(() => settle, [scope, settle]);

  // 每一轮渲染之后看一眼有没有排着的跳转：跳之前要先展开 / 切视图 / 取回的，到这一轮才在页面上。
  useLayoutEffect(() => {
    const job = pending.current;
    const root = page.current;
    if (!job || !root || !settled) return;
    const target = findAnchor(root, job.anchor) ?? (job.options.fallback ? findAnchor(root, job.options.fallback) : null);
    if (!target) return;
    settle();
    measureBar(root);
    target.scrollIntoView({ block: job.options.block ?? "start" });
    if (job.options.flash === false) return;
    flash(target.classList.contains("retro-event") ? target.querySelector(".retro-ev-head")
      : target.classList.contains("retro-decision") ? target.querySelector("h3") : target);
  });

  const spy = useCallback(() => {
    const root = page.current;
    if (!root) return;
    const top = contentTop(root) + SPY_SLACK;
    let current: string | undefined;
    for (const element of root.querySelectorAll<HTMLElement>(".retro-sheet [data-retro-anchor]")) {
      if (current !== undefined && element.getBoundingClientRect().top > top) break;
      current = anchorOf(element);
    }
    setActive(current ?? null);
  }, [page]);

  useEffect(() => {
    const root = page.current;
    if (!glance || !root) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; spy(); });
    };
    root.addEventListener("scroll", onScroll, { passive: true });
    spy();
    return () => { root.removeEventListener("scroll", onScroll); cancelAnimationFrame(frame); };
  }, [glance, page, spy, tick]);

  // 工具栏自己变高变矮（没在跳）：更新 --retro-bar-h，速览开着就按新的上沿重新亮一次。
  const glanceRef = useRef(glance);
  glanceRef.current = glance;
  useLayoutEffect(() => {
    const root = page.current;
    const bar = root?.querySelector<HTMLElement>(".retro-bar");
    if (!root || !bar) return;
    measureBar(root);
    const observer = new ResizeObserver(() => {
      measureBar(root);
      if (glanceRef.current) spy();
    });
    observer.observe(bar);
    return () => observer.disconnect();
  }, [page, spy]);

  return { active, jump, cancel, invalidate: settle, spy };
}
