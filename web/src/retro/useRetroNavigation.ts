import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

// 时间线上的「跳过去」和「速览跟着亮」。
//
// 跳：要跳的那一块往往这一刻还不在页面上（跨天的事折着，那天那一行要先展开才有；从决策跳回来
// 还得先切回事视图）。所以只记下「要跳到哪」，等这一轮渲染落到页面上再滚过去、闪一下。
//
// 跟着亮：速览开着时，按时间线顶上正看着的是哪一块，亮出速览里对应那一条。展开着的跨天的事按它
// 每天那一行算；折着的跨天事没有每天那一行，速览里它那几天都算它（判据在 RetroGlance）。
//
// 「顶上」是吸顶工具栏的下沿，不是滚动区的上沿：工具栏窄了会折成两三行，高度跟着变。跳过去时
// 留出的空（CSS 的 scroll-margin-top）、跟着亮、全部展开 / 折叠后停在哪，都量它的实际高度
// （--retro-bar-h 跟着 ResizeObserver 走），不写死一个单行时的数。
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

export function useRetroNavigation(page: RefObject<HTMLDivElement | null>, glance: boolean) {
  const [active, setActive] = useState<string | null>(null);
  const pending = useRef<{ anchor: string; options: JumpOptions } | null>(null);
  const [tick, setTick] = useState(0);

  const jump = useCallback((anchor: string, options: JumpOptions = {}) => {
    pending.current = { anchor, options };
    setTick((value) => value + 1);
  }, []);

  // 每一轮渲染之后看一眼有没有排着的跳转：跳之前要先展开 / 切视图的，到这一轮才在页面上。
  const cancel = useCallback(() => { pending.current = null; }, []);

  useLayoutEffect(() => {
    const job = pending.current;
    if (!job) return;
    const target = findAnchor(page.current, job.anchor) ?? (job.options.fallback ? findAnchor(page.current, job.options.fallback) : null);
    if (!target) return;
    pending.current = null;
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

  // 工具栏高度写进 --retro-bar-h，给 scroll-margin-top 用。
  useLayoutEffect(() => {
    const root = page.current;
    const bar = root?.querySelector<HTMLElement>(".retro-bar");
    if (!root || !bar) return;
    const measure = () => root.style.setProperty("--retro-bar-h", `${bar.offsetHeight}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [page]);

  return { active, jump, cancel, spy };
}
