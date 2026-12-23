import { useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { DotsThree } from "@phosphor-icons/react";
import { useDismissable } from "../lib/useDismissable.ts";
import { IconButton } from "./IconButton.tsx";
import type { HoverTipPlacement } from "./HoverTip.tsx";
import { useFloatingMenu, useMenuKeys } from "./floatingMenu.ts";

export type IconMenuItem = {
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  /** 置灰但点得到：此刻做不了，`onPick` 只说为什么。 */
  blocked?: boolean;
  testId?: string;
  onPick: () => void;
};

/**
 * 一颗「更多」图标键加它弹出来的那张菜单。回合尾、气泡、「查看」那一格头带的「更多」都是它：
 * 平时只画三个点，名字在提示里，菜单的关法（点外面、Esc、焦点回到键上）走 useDismissable。
 *
 * 菜单 portal 到 body、按视口 fixed 定位，每一项都够得着（见 floatingMenu.ts）。
 */
export function IconMenu({ label = "更多", items, placement, size = "sm", align = "start", side = "below", buttonRef, className }: {
  label?: string;
  items: IconMenuItem[];
  placement?: HoverTipPlacement;
  size?: "md" | "sm";
  /** 菜单贴着键的哪一边展开。 */
  align?: "start" | "end";
  /** 菜单开在键的下面还是上面（贴着屏幕底的回复框里开在上面）。开在下面却会被裁掉时（会话最后
   *  一回合的「更多」，下面就是回复框）自动翻到上面。 */
  side?: "below" | "above";
  /** 菜单项开出对话框时，关掉对话框要把焦点还给这颗键：调用方拿着它。 */
  buttonRef?: RefObject<HTMLButtonElement | null>;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const ownButton = useRef<HTMLButtonElement>(null);
  const button = buttonRef ?? ownButton;
  const menu = useRef<HTMLDivElement>(null);
  // 菜单不在键的 DOM 里了：点菜单本身算「里面」（containerRef），点键算「回到键上」——
  // restoreFocusRef 里的点击 useDismissable 本来就不当成点外面，键自己的 onClick 负责开合。
  useDismissable({ enabled: open, containerRef: menu, onClose: () => setOpen(false), restoreFocusRef: button });
  const place = useFloatingMenu(open, button, menu, { align, side }, items.length);
  const onMenuKeyDown = useMenuKeys({ open, ready: !!place, panelRef: menu, anchorRef: button, onClose: () => setOpen(false), contentKey: items.length });
  if (!items.length) return null;
  return (
    <span className={`ui-icon-menu-anchor${className ? ` ${className}` : ""}`}>
      <IconButton
        ref={button}
        label={label}
        size={size}
        placement={placement}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <DotsThree size={size === "sm" ? 15 : 17} weight="bold" aria-hidden="true" />
      </IconButton>
      {open && createPortal(
        <div
          ref={menu}
          className={`ui-icon-menu is-floating${align === "end" ? " is-end" : ""}${place?.up ? " is-above" : ""}`}
          role="menu"
          aria-label={label}
          style={place?.style ?? { visibility: "hidden" }}
          onKeyDown={onMenuKeyDown}
        >
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              className={item.danger ? "is-danger" : undefined}
              disabled={item.disabled}
              aria-disabled={item.blocked ? true : undefined}
              data-testid={item.testId}
              onClick={() => { setOpen(false); item.onPick(); }}
            >
              {item.icon}{item.label}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </span>
  );
}
