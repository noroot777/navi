import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { CornersIn, CornersOut, X } from "@phosphor-icons/react";
import { IconButton } from "../components/IconButton.tsx";
import { IconMenu, type IconMenuItem } from "../components/IconMenu.tsx";

/** 头带上一颗可以被收进「更多」的图标键。收进去时菜单里念 `tip`（说的是「点了会怎样」）。 */
export type ViewerAction = {
  key: string;
  label: string;
  tip?: string;
  icon: ReactNode;
  onClick: () => void;
  pressed?: boolean;
  disabled?: boolean;
};

/** 「‹ 3 / 13 ›」那一组。放得下时整组摆在名字后面，放不下时两颗键进「更多」。 */
export type ViewerReel = {
  index: number;
  total: number;
  prev: ViewerAction;
  next: ViewerAction;
};

// 一颗图标键 24 + 它前面的间距 2；翻页组是两颗键夹一段 40px 的计数、右边留 6，再加间距 2。
const ICON_SLOT = 26;
const REEL_SLOT = 24 + 40 + 24 + 6 + 2;
// 名字右边的 8、常驻那一段前面的 2、放大/关闭前面的 8 + 2（见 files.css）。
const BAR_GAPS = 20;
/** 名字至少留这么宽：再窄就认不出摊的是哪一份了。 */
const TITLE_MIN = 72;

/**
 * 「查看」那一格的头带：文件全文、单文件 diff、文件夹详情共用。
 *
 * 只有一行，宽度不变量在这里守：右侧面板最窄只剩两百来像素，而动作的多少随文件类型变
 * （网页多一颗、翻页多一组）。所以分三档——
 *  · 关闭、「更多」、`fixed`（自己带弹出菜单、搬不进「更多」的那一两颗）永远在；
 *  · 名字占剩下的宽度，给它预留 `TITLE_MIN`；
 *  · 放大、`reel`、`actions` 按这个先后能摆几颗摆几颗，摆不下的从后往前收进「更多」，排在
 *    常驻菜单项前面。放大排第一：面板窄的时候正是最想放大的时候。
 * 宽度在布局阶段量、随面板拖动重算，所以不会先溢出一帧再缩回来。
 */
export function ViewerBar({
  title,
  reel,
  actions = [],
  fixed,
  menu = [],
  zoomed,
  onToggleZoom,
  closeLabel,
  onClose,
}: {
  title: ReactNode;
  reel?: ViewerReel | null;
  actions?: ViewerAction[];
  fixed?: ReactNode;
  menu?: IconMenuItem[];
  zoomed: boolean;
  onToggleZoom?: () => void;
  closeLabel: string;
  onClose: () => void;
}) {
  const bar = useRef<HTMLElement>(null);
  const fixedBox = useRef<HTMLSpanElement>(null);
  const closeKey = useRef<HTMLButtonElement>(null);
  const [room, setRoom] = useState(Number.POSITIVE_INFINITY);

  useLayoutEffect(() => {
    const element = bar.current;
    if (!element) return;
    const measure = () => {
      const style = getComputedStyle(element);
      const inner = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      // 只量真正常驻的那几颗。放大虽然也摆在最右那一段，但它会被收进「更多」，宽度记在
      // 下面的 slots 里——连它一起量的话，它在外面时被扣两遍、收进去后只扣一遍，拖动面板时
      // 就在两种结果之间来回跳。
      const pinned = (fixedBox.current?.offsetWidth ?? 0) + (closeKey.current?.offsetWidth ?? 0) + BAR_GAPS;
      setRoom(inner - pinned - TITLE_MIN);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const zoom: ViewerAction | null = onToggleZoom ? {
    key: "zoom",
    label: zoomed ? "退出放大" : "放大",
    tip: zoomed ? "退出放大 · Esc" : "放大",
    icon: zoomed ? <CornersIn size={14} aria-hidden="true" /> : <CornersOut size={14} aria-hidden="true" />,
    onClick: onToggleZoom,
  } : null;
  const slots = [...(zoom ? [ICON_SLOT] : []), ...(reel ? [REEL_SLOT] : []), ...actions.map(() => ICON_SLOT)];
  const fits = (budget: number) => {
    let used = 0;
    let count = 0;
    for (const width of slots) {
      if (used + width > budget) break;
      used += width;
      count += 1;
    }
    return count;
  };
  // 「更多」不算在量出来的那一段里：本来就有常驻菜单时它一直在，要扣掉；没有的话，只有真有
  // 东西收进去才多出这一颗。
  let shown = fits(menu.length ? room - ICON_SLOT : room);
  if (!menu.length && shown < slots.length) shown = fits(room - ICON_SLOT);

  let left = shown;
  const zoomInline = !!zoom && left-- > 0;
  const reelInline = !!reel && left-- > 0;
  const inlineActions = actions.slice(0, Math.max(0, left));
  const folded = actions.slice(inlineActions.length);
  const overflow: IconMenuItem[] = [
    ...(zoom && !zoomInline ? [zoom] : []),
    ...(reel && !reelInline ? [reel.prev, reel.next] : []),
    ...folded,
  ].map((action) => ({
    label: action.tip ?? action.label,
    icon: action.icon,
    disabled: action.disabled,
    onPick: action.onClick,
  }));
  const moreItems = [...overflow, ...menu];

  return (
    <header className="file-viewer__bar" ref={bar}>
      {title}
      {reel && reelInline && (
        <span className="file-viewer__reel">
          <ActionButton action={reel.prev} />
          <small aria-label={`这一组里的第 ${reel.index + 1} 个，共 ${reel.total} 个`}>{reel.index + 1} / {reel.total}</small>
          <ActionButton action={reel.next} />
        </span>
      )}
      {inlineActions.map((action) => <ActionButton key={action.key} action={action} />)}
      <span className="file-viewer__pinned" ref={fixedBox}>{fixed}</span>
      {moreItems.length > 0 && <IconMenu align="end" items={moreItems} />}
      {/* 放大、关闭管的是这一格本身，不是里面那份文件，位置永远不变。 */}
      <span className="file-viewer__window">
        {zoom && zoomInline && <ActionButton action={zoom} />}
        <IconButton ref={closeKey} size="sm" label={closeLabel} tip="关闭" onClick={onClose}>
          <X size={14} aria-hidden="true" />
        </IconButton>
      </span>
    </header>
  );
}

function ActionButton({ action }: { action: ViewerAction }) {
  return (
    <IconButton
      size="sm"
      label={action.label}
      tip={action.tip}
      aria-pressed={action.pressed}
      disabled={action.disabled}
      onClick={action.onClick}
    >
      {action.icon}
    </IconButton>
  );
}
