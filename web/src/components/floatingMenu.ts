import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { layerAbove } from "./selectPlacement.ts";

/**
 * 挂在一颗键上、portal 到 body 的 fixed 菜单放在哪。「更多」（IconMenu）、「打开方式」、
 * 「用 IDE 打开」共用。
 *
 * 键常常待在会裁剪的容器里（右侧面板窄到两百来像素、查看区只剩两百来像素高），就地绝对
 * 定位时菜单的左边和下半截会被容器削掉，最底下那项点不到，外面也滚不出来。所以不变量是
 * **每一项都够得着**：左右夹在视口里；上下挑装得下的那一边（`side="above"` 先看上面），
 * 两头都装不下就开在宽裕的一边、限高到那一边的余量，菜单自己滚。
 *
 * 量的是菜单的自然高度（scrollHeight，不受上一次限高影响）。开着的时候一直跟着量：会话
 * 还会滚、窗口还会变，位置和方向跟着重算。
 */
export type FloatingPlace = { up: boolean; style: CSSProperties };

const GAP = 4;
const EDGE = 8;

export function placeFloatingMenu(
  anchor: HTMLElement,
  panel: HTMLElement,
  { align, side = "below", cap = Number.POSITIVE_INFINITY }: { align: "start" | "end"; side?: "below" | "above"; cap?: number },
): FloatingPlace {
  const rect = anchor.getBoundingClientRect();
  const width = panel.offsetWidth;
  const height = Math.min(panel.scrollHeight, cap);
  const below = window.innerHeight - rect.bottom - GAP - EDGE;
  const above = rect.top - GAP - EDGE;
  const up = side === "above"
    ? !(above < height && below > above)
    : below < height && above > below;
  const room = Math.max(0, Math.min(cap, up ? above : below));
  const start = align === "end" ? rect.right - width : rect.left;
  const left = Math.max(EDGE, Math.min(start, window.innerWidth - width - EDGE));
  return {
    up,
    style: {
      position: "fixed",
      left,
      right: "auto",
      ...(up ? { top: "auto", bottom: window.innerHeight - rect.top + GAP } : { top: rect.bottom + GAP, bottom: "auto" }),
      maxHeight: room,
      zIndex: Math.max(70, layerAbove(anchor)),
    },
  };
}

/** 开着时算位置并跟着滚动、缩放重算；没量出来之前返回 null（调用方先藏着画一帧）。 */
export function useFloatingMenu(
  open: boolean,
  anchorRef: RefObject<HTMLElement | null>,
  panelRef: RefObject<HTMLElement | null>,
  options: { align: "start" | "end"; side?: "below" | "above"; cap?: number },
  /** 菜单内容变了（条目多了少了、探测结果回来了）要重量一次。 */
  contentKey: unknown = null,
): FloatingPlace | null {
  const [place, setPlace] = useState<FloatingPlace | null>(null);
  const { align, side, cap } = options;
  useLayoutEffect(() => {
    if (!open) {
      setPlace(null);
      return;
    }
    const sync = () => {
      const anchor = anchorRef.current;
      const panel = panelRef.current;
      if (anchor && panel) setPlace(placeFloatingMenu(anchor, panel, { align, side, cap }));
    };
    sync();
    window.addEventListener("scroll", sync, true);
    window.addEventListener("resize", sync);
    return () => {
      window.removeEventListener("scroll", sync, true);
      window.removeEventListener("resize", sync);
    };
  }, [align, anchorRef, cap, contentKey, open, panelRef, side]);
  return place;
}

const ITEMS = "[role=menuitem]:not(:disabled), [role=menuitemradio]:not(:disabled), [role=menuitemcheckbox]:not(:disabled)";

/**
 * 菜单的键盘那一半。菜单 portal 到 body 以后不再紧跟在键的后面，「按 Tab 就进到第一项」
 * 这条自然顺序断了——Tab 会先走到页面上后面的按钮（窄面板里正是「关闭」）。所以照菜单键
 * 的通行做法自己接管：
 *  · 菜单一露面（位置量好之后，藏着的元素拿不到焦点）焦点进第一项；内容后到的菜单（探测
 *    结果回来，前面多出几项）只要人还没挪过焦点，就跟着落到新的第一项；
 *  · ↑ ↓ 在项之间绕圈，Home / End 到头尾；
 *  · Tab 收起菜单、焦点回到键上（Esc 由 useDismissable 收、同样还焦点）。
 * 返回的 onKeyDown 挂在菜单的外层上。
 */
export function useMenuKeys({
  open,
  ready,
  panelRef,
  anchorRef,
  onClose,
  contentKey = null,
}: {
  open: boolean;
  /** 位置量好了、菜单看得见了。 */
  ready: boolean;
  /** 菜单内容变了（同 useFloatingMenu 那一个）。 */
  contentKey?: unknown;
  panelRef: RefObject<HTMLElement | null>;
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  // 我们自己放进去的那一下焦点落在哪；人一挪，就不再替他动。
  const placed = useRef<Element | null>(null);
  useEffect(() => {
    if (!open || !ready) {
      placed.current = null;
      return;
    }
    const panel = panelRef.current;
    if (!panel) return;
    const active = document.activeElement;
    if (panel.contains(active) && active !== placed.current) return;
    const first = panel.querySelector<HTMLElement>(ITEMS);
    if (!first || first === active) return;
    first.focus();
    placed.current = first;
  }, [contentKey, open, panelRef, ready]);

  return (event: ReactKeyboardEvent) => {
    const items = [...(panelRef.current?.querySelectorAll<HTMLElement>(ITEMS) ?? [])];
    if (event.key === "Tab") {
      event.preventDefault();
      onClose();
      anchorRef.current?.focus();
      return;
    }
    if (!items.length) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = {
      ArrowDown: items[(at + 1) % items.length],
      ArrowUp: items[(at - 1 + items.length) % items.length],
      Home: items[0],
      End: items[items.length - 1],
    }[event.key];
    if (!next) return;
    event.preventDefault();
    next.focus();
  };
}
