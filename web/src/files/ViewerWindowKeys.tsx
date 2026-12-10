import { X } from "@phosphor-icons/react";
import { IconButton } from "../components/IconButton.tsx";
import { ZoomToggle } from "../lib/zoomLayer.tsx";

/**
 * 「查看」那一格头带最右边的放大 / 关闭。文件全文、单文件 diff、文件夹详情三种内容共用：
 * 它们管的是这一格本身，不是里面那份文件，所以跟前面那排文件动作隔开一点、位置永远不变。
 */
export function ViewerWindowKeys({
  zoomed,
  onToggleZoom,
  closeLabel,
  onClose,
}: {
  zoomed: boolean;
  onToggleZoom?: () => void;
  closeLabel: string;
  onClose: () => void;
}) {
  return (
    <span className="file-viewer__window">
      {onToggleZoom && <ZoomToggle zoomed={zoomed} onToggle={onToggleZoom} />}
      <IconButton size="sm" label={closeLabel} tip="关闭" onClick={onClose}>
        <X size={14} aria-hidden="true" />
      </IconButton>
    </span>
  );
}
