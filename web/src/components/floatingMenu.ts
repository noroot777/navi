import { useLayoutEffect, useState, type CSSProperties, type RefObject } from "react";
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
