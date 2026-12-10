import { useEffect, useMemo, useState } from "react";
import { Columns, FileText, Warning } from "@phosphor-icons/react";
import { ViewerBar } from "../files/ViewerBar.tsx";
import { api, type ScmChangeKind } from "../lib/api.ts";
import { useZoomLayer } from "../lib/zoomLayer.tsx";
import { countDiffLines, parseDiffLines } from "../review/diffModel.ts";
import { DiffBody } from "../review/DiffBody.tsx";
import { useDiffLayout } from "../review/diffLayout.ts";
import { branchDiffReason, type ScmDiffKind } from "./scmModel.ts";
import { NaviLoader } from "../brand/NaviLoader.tsx";

// 单个文件的 diff，摆在右侧面板「查看」那一格（跟 FileViewer 同一个位置，也沿用它的外壳样式：
// 两者是同一块内容的两种读法，没必要各长一套边框和标题栏）。
//
// 两类数据源共用这一个查看器：工作区那三档（索引/工作树/未跟踪）和 `branch`（这条任务
// 分支相对合入目标**已经提交**的那份）。对用户来说都是「这个文件改了什么」，差别只在拿
// 哪一段来比——那句差别写在标题栏的副标题里，不值得为它另起一个组件。
//
// 解析复用 `review/diffModel.ts`：这里和分支审查读的是同一种 `git diff` 文本，行号推算
// 的坑（文件头的 `---`/`+++` 不能当增删行）只该踩一次。

const INITIAL_LINES = 400;

const SOURCE_LABEL: Record<ScmDiffKind, string> = {
  staged: "已暂存",
  unstaged: "工作区改动",
  untracked: "未跟踪 · 全文视为新增",
  branch: "已提交 · 相对合入目标",
};

/** 两个接口的返回体收敛成同一份形状。`unavailable` 只有 `branch` 那档给得出。 */
type ViewerDiff = {
  diff: string;
  truncated: boolean;
  limitBytes: number;
  binary: boolean;
  unavailable: string | null;
};

export function ScmDiffViewer({
  taskId,
  path,
  source,
  origPath,
  kind,
  zoomed = false,
  onToggleZoom,
  onExitZoom,
  onOpenFile,
  onClose,
}: {
  taskId: string;
  path: string;
  source: ScmDiffKind;
  origPath: string | null;
  kind?: ScmChangeKind;
  /** 放大态。由 `useFileView` 持有，diff 与全文互切时才不会掉。 */
  zoomed?: boolean;
  onToggleZoom?: () => void;
  onExitZoom?: () => void;
  /** 「查看文件全文」。文件树把有改动的文件直接摊成 diff，全文的入口就落在这里。 */
  onOpenFile?: () => void;
  onClose: () => void;
}) {
  const [diff, setDiff] = useState<ViewerDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [visible, setVisible] = useState(INITIAL_LINES);
  const [layout, setLayout] = useDiffLayout();
  const zoom = useZoomLayer({
    zoomed,
    onExit: () => onExitZoom?.(),
    label: `放大查看改动：${path}`,
    className: "zoom-layer--file",
  });

  useEffect(() => {
    let alive = true;
    setDiff(null);
    setError(null);
    setVisible(INITIAL_LINES);
    const load: Promise<ViewerDiff> = source === "branch"
      ? api.taskBranchFileDiff(taskId, path, origPath).then((result) => ({
        diff: result.diff,
        truncated: result.truncated,
        limitBytes: result.limitBytes,
        binary: result.binary,
        // 这一档「读不到」是**正常返回**而不是抛错（分支可能已经被验收清掉了），
        // 所以不能只接 catch，得自己把它翻成一句话。
        unavailable: result.available ? null : branchDiffReason(result.reason),
      }))
      : api.taskScmDiff(taskId, path, source, origPath).then((result) => ({
        diff: result.diff,
        truncated: result.truncated,
        limitBytes: result.limitBytes,
        binary: result.binary,
        unavailable: null,
      }));
    load
      .then((result) => { if (alive) setDiff(result); })
      .catch((reason: unknown) => { if (alive) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { alive = false; };
  }, [origPath, path, source, taskId]);

  const lines = useMemo(() => parseDiffLines(diff?.diff ?? ""), [diff?.diff]);
  const counts = useMemo(() => countDiffLines(lines), [lines]);
  const empty = diff && !diff.unavailable && (diff.binary || !diff.diff.trim());

  return zoom.render(
    <div className="file-viewer" aria-label={source === "branch" ? "已提交的改动" : "工作区改动"}>
      <ViewerBar
        title={(
          <div className="file-viewer__title">
            <b>{path.split("/").pop()}</b>
            {/* 增删数排在副标题最前：说的就是这份文件，窄到省略时也不该先被吃掉；名字独占
                上面那一行。 */}
            <small>
              {diff && !diff.binary && !diff.unavailable && (
                <span className="scm-diff__counts">
                  <i className={counts.additions ? undefined : "is-zero"}>+{counts.additions}</i>
                  <em className={counts.deletions ? undefined : "is-zero"}>−{counts.deletions}</em>
                </span>
              )}
              {origPath ? `${origPath} → ` : ""}{path} · {SOURCE_LABEL[source]}
            </small>
          </div>
        )}
        actions={[
          // 单栏 / 并排在这里是一颗开关而不是两段：按下去就是并排，松开回单栏。
          ...(diff && !empty && !diff.unavailable ? [{
            key: "layout",
            label: "并排对比",
            tip: layout === "split" ? "回到单栏" : "并排对比",
            icon: <Columns size={14} aria-hidden="true" />,
            pressed: layout === "split",
            onClick: () => setLayout(layout === "split" ? "unified" : "split"),
          }] : []),
          // 删掉的文件没有全文可看，这个入口就不给——给了只会点出一句「读不到」。
          ...(onOpenFile && kind !== "deleted" ? [{
            key: "file",
            label: "查看文件全文",
            icon: <FileText size={14} aria-hidden="true" />,
            onClick: onOpenFile,
          }] : []),
        ]}
        zoomed={zoomed}
        onToggleZoom={onToggleZoom}
        closeLabel="关闭 diff 查看"
        onClose={onClose}
      />

      {diff?.truncated && (
        <p className="file-viewer__notice">
          <Warning size={12} aria-hidden="true" />
          diff 超过 {Math.round(diff.limitBytes / 1024)} KB，只显示了截断后的内容。
        </p>
      )}

      <div className="file-viewer__body">
        {!diff && !error && <p className="file-viewer__state"><NaviLoader />正在生成 diff…</p>}
        {error && <p className="file-viewer__state is-error"><Warning size={14} aria-hidden="true" />{error}</p>}
        {diff?.unavailable && (
          <p className="file-viewer__state is-error"><Warning size={14} aria-hidden="true" />读不到这个文件的改动：{diff.unavailable}。</p>
        )}
        {empty && (
          <p className="file-viewer__state">
            {diff.binary ? "二进制文件，没有可显示的文本 diff。" : "没有差异可显示——文件内容可能已经和对比基准一致。"}
          </p>
        )}
        {diff && !empty && !diff.unavailable && (
          <DiffBody
            lines={lines}
            layout={layout}
            visible={visible}
            step={INITIAL_LINES}
            onMore={() => setVisible((count) => count + INITIAL_LINES)}
            label={`${path} 的改动`}
          />
        )}
      </div>
    </div>,
  );
}
