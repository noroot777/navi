import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  CaretLeft,
  CaretRight,
  Code,
  Copy,
  DownloadSimple,
  FolderOpen,
  GitDiff,
  Globe,
  Trash,
  Warning,
} from "@phosphor-icons/react";
import { useViaHub } from "../auth/authContext.ts";
import { ImageZoomControls } from "../components/ImageZoomControls.tsx";
import { Button } from "../components/ui.tsx";
import { useImageZoom } from "../components/useImageZoom.ts";
import { shownDelivered, splitDelivered } from "@navi/shared/delivered-path";
import { api, type FileContent } from "../lib/api.ts";
import { downloadUrl } from "../lib/downloadUrl.ts";
import { apiUrl } from "../lib/hubMachine.ts";
import { useTypography } from "../lib/typography.ts";
import { useZoomLayer } from "../lib/zoomLayer.tsx";
import { isAudioPath, isVideoPath } from "../task-detail/utils.ts";
import { formatSize, isImageName } from "./fileModel.ts";
import { MARKDOWN_PATTERN, MarkdownFileBody } from "./MarkdownFileBody.tsx";
import { useOnComputerOnly } from "./onComputerOnly.ts";
import { OpenWithMenu } from "./OpenWithMenu.tsx";
import { useDeleteEntry } from "./useDeleteEntry.tsx";
import type { FileAnchor } from "./useFileView.ts";
import { ViewerBar } from "./ViewerBar.tsx";
import { NaviLoader } from "../brand/NaviLoader.tsx";

function TextBody({ file, anchor }: { file: FileContent; anchor: FileAnchor | null }) {
  const lines = useMemo(() => (file.text ?? "").split("\n"), [file.text]);
  const gutter = useRef<HTMLDivElement>(null);
  const line = anchor?.line !== undefined && anchor.line <= lines.length ? anchor.line : null;
  const mark = useRef<HTMLDivElement>(null);
  const typography = useTypography();
  // 位置照行号那一格量，不按「行高 × 行数」算：浏览器把每行高度取整过，几百行就差出半行。
  // 开着文件时改了字号、字体，行高跟着变，要重新量。
  useLayoutEffect(() => {
    const number = line === null ? null : gutter.current?.children[line - 1] as HTMLElement | undefined;
    if (number && mark.current) mark.current.style.top = `${number.offsetTop}px`;
  }, [line, typography]);
  // 滚动留在 effect 里：外层换文件时会在 layout 阶段把滚动位置归零。
  useEffect(() => {
    if (line !== null) gutter.current?.children[line - 1]?.scrollIntoView({ block: "center" });
  }, [anchor, line]);
  return (
    <div className="file-viewer__code">
      {line !== null && <div className="file-viewer__line" ref={mark} />}
      <div className="file-viewer__gutter" aria-hidden="true" ref={gutter}>
        {lines.map((_line, index) => <span key={index}>{index + 1}</span>)}
      </div>
      <pre className="file-viewer__text"><code>{file.text}</code></pre>
    </div>
  );
}

// 文件里的图片就在查看器里原地缩放，跟大图灯箱同一套手势与工具条；左右键照旧留给连续翻图。
function ImageBody({ src, name }: { src: string; name: string }) {
  const box = useRef<HTMLDivElement>(null);
  const zoom = useImageZoom(src, box);
  return (
    <div className="file-viewer__media file-viewer__media--image" ref={box}>
      <img {...zoom.imageProps} ref={zoom.imageRef} src={src} alt={name} draggable={false} />
      <ImageZoomControls zoom={zoom} />
    </div>
  );
}

/**
 * 任务做出来的网页，就地渲染。
 *
 * `sandbox` 里**故意没有 `allow-same-origin`**：这些 html 是 agent 现写的，给了它就等于
 * 让页面以 navi 自己的源跑脚本，读得到登录态、能带着 cookie 调 navi 的接口。服务端那条
 * `/tasks/:id/page/<令牌>/*` 还会再压一道同样的 CSP，直接在地址栏打开也照样被钉住。
 *
 * 地址由服务端随文件内容一起发（`pageUrl`），前端不自己拼：里面那段令牌是挡住第三方
 * 站点的那一道。根路径资源（`/assets/…`）的改写也在服务端做。
 *
 * 跑不全的那一类由服务端在 `pageNotice` 里说明（模块脚本在沙箱里加载不了——给它放行
 * 就等于把工作区文件交给页面读）。加上页面在**打包后的 JS 里** `fetch("/api/…")` 这种
 * 改不动的地址，所以头上那颗「在浏览器中打开」是**兜底出口**，不是冗余入口。经 Hub 打开时没有这个出口：
 * 那颗换成新标签页，看的还是这条被钉住的地址，图的是手机上占满整屏。
 */
function PageBody({ url, path }: { url: string; path: string }) {
  return (
    <iframe
      className="file-viewer__page"
      src={apiUrl(url)}
      sandbox="allow-scripts allow-forms allow-popups allow-modals"
      aria-label={`${path} 页面预览`}
    />
  );
}

function Body({
  taskId,
  file,
  anchor,
  pageUrl,
  showSource,
  onDownload,
}: {
  taskId: string;
  file: FileContent;
  anchor: FileAnchor | null;
  pageUrl: string | null;
  showSource: boolean;
  /** 经 Hub 打开时才有：看不了的文件存到手上这台设备，直接打开时走「打开方式」。 */
  onDownload: (() => void) | null;
}) {
  const rawUrl = api.taskFileRawUrl(taskId, file.path);
  if (file.kind === "image") return <ImageBody src={rawUrl} name={file.name} />;
  if (file.kind === "pdf") {
    // iframe 的无障碍名用 aria-label 而不是 title：原生 title 在这个仓库是受管控的存量。
    // 不加 `sandbox` 属性：Chrome 对带 sandbox 的 iframe（放开哪几项都一样）一律不起内置的 PDF 查看器，只剩一张
    // 「打不开」的图（2026-12-22 实测）。隔离靠响应本身：经 Hub 时 Hub 给它盖 `CSP: sandbox` + nosniff，Chrome
    // 照常渲染（同一次实测）；查看器本身是浏览器的扩展页，碰不到这个页面（docs/hub.md 3.2 第 4 条）。
    return <iframe className="file-viewer__pdf" src={rawUrl} aria-label={`${file.name} 预览`} />;
  }
  if (pageUrl && !showSource) return <PageBody url={pageUrl} path={file.path} />;
  if (isVideoPath(file.path)) {
    return (
      <div className="file-viewer__media">
        {/* eslint-disable-next-line jsx-a11y/media-has-caption -- 任务产出的视频没有字幕轨可挂 */}
        <video className="file-viewer__video" src={rawUrl} controls preload="metadata" />
      </div>
    );
  }
  if (isAudioPath(file.path)) {
    return (
      <div className="file-viewer__media">
        <audio className="file-viewer__audio" src={rawUrl} controls preload="metadata" />
      </div>
    );
  }
  if (file.kind === "text" && MARKDOWN_PATTERN.test(file.path) && !showSource) {
    return <MarkdownFileBody taskId={taskId} file={file} anchor={anchor} />;
  }
  if (file.kind === "binary") {
    return (
      <div className="file-viewer__placeholder">
        <b>{onDownload ? "这种文件要下载后打开" : "这是一个二进制文件"}</b>
        {onDownload
          ? <Button onClick={onDownload}>下载</Button>
          : <p>网页里没法有意义地显示它的内容。用上方的「打开方式」交给本机的应用，或者在文件夹中查看。</p>}
      </div>
    );
  }
  return <TextBody file={file} anchor={anchor} />;
}

const EDITABLE = "input, textarea, select, [contenteditable='true'], [contenteditable='']";

/**
 * 左右方向键翻上一张/下一张。
 *
 * **只在图片上接管这两个键**：文本全文和网页源码是横向滚得动的，PDF 与音视频里箭头本来
 * 就有意思（翻页、快进），抢过来等于把人家的键掰坏了。顶栏那两颗按钮不受这条限制——它
 * 们不跟任何东西抢。
 *
 * 挂在冒泡阶段：大图浮层（`ImagePreview`）在捕获阶段拦这两个键翻它自己的那一组，浮层开
 * 着时它先 `stopImmediatePropagation`，这里就收不到——层叠顺序对的那一头赢。
 */
function useReelKeys(enabled: boolean, onStep: ((delta: number) => void) | undefined) {
  useEffect(() => {
    if (!enabled || !onStep) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if (event.target instanceof Element && event.target.closest(EDITABLE)) return;
      event.preventDefault();
      onStep(event.key === "ArrowLeft" ? -1 : 1);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [enabled, onStep]);
}

/**
 * 文件查看器，摆在右侧面板「查看」那一格（files/fileViewTab.tsx）。
 *
 * 不另开弹层、也不替换中间那一栏：看文件时通常要对着 agent 说话，会话和回复框得一直在。
 * 顶上这条就是那一格的头带（名字、动作、关闭），宿主不再另画一条。
 */
export function FileViewer({
  taskId,
  path,
  anchor = null,
  reel,
  onStep,
  zoomed = false,
  onToggleZoom,
  onExitZoom,
  onOpenDiff,
  onClose,
  notify,
}: {
  taskId: string;
  path: string;
  /** 打开后停在哪一节（Markdown 排版那一面）或哪一行（源码那一面）。 */
  anchor?: FileAnchor | null;
  /**
   * 这份文件是从哪一串里点开的（同一组生成物、同一层文件），按页面上的先后排。给了就能
   * 在这儿直接翻下一张，不用每看一张都回侧栏点一次——十几张截图的任务这是常态。
   */
  reel?: readonly string[] | null;
  onStep?: (delta: number) => void;
  /** 放大态。由 `useFileView` 持有，全文与 diff 互切时才不会掉。 */
  zoomed?: boolean;
  onToggleZoom?: () => void;
  onExitZoom?: () => void;
  /** 「查看改动」：从 diff 切过来的那次才有，点回去还是刚才那一份 diff。 */
  onOpenDiff?: () => void;
  onClose: () => void;
  notify: (message: string) => void;
}) {
  // 经 Hub 打开时人不在那台电脑前：在它屏幕上打开东西的入口置灰，另给在手上这台设备看得到的。
  const viaHub = useViaHub();
  /** 成品的地址里有一段只给程序认的，不给人看；它是交付时定下的那一份，也不在这里删。 */
  const delivered = splitDelivered(path);
  const shownPath = delivered ? shownDelivered(delivered.rest) : path;
  const blocked = useOnComputerOnly();
  const [file, setFile] = useState<FileContent | null>(null);
  /** `file` 是按哪个路径取回来的：换文件那一刻屏幕上还是上一份，锚点不能拿去滚它。 */
  const [loadedPath, setLoadedPath] = useState<string | null>(null);
  /** 网页预览地址（带令牌，服务端随内容发下来）。不是网页就一直是 null。 */
  const [pageUrl, setPageUrl] = useState<string | null>(null);
  /** 这份网页在沙箱里跑不全时的说明，同样由服务端判定（前端没法知道它加载了什么）。 */
  const [pageNotice, setPageNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [revealing, setRevealing] = useState(false);
  // 网页和 Markdown 默认渲染、可切回源码。默认摊开渲染那一面：点开一份 html 十有八九是想看
  // 它长什么样，想读源码的人按一下就有；换文件时重置，不然上一个文件选的「源码」会跟着带到
  // 下一个。
  const markdown = file?.kind === "text" && MARKDOWN_PATTERN.test(file.path);
  const [showSource, setShowSource] = useState(false);
  useEffect(() => setShowSource(false), [path]);
  // 指着某一节的链接要的是排版里的那一节，源码那一面没有可滚的标题；指着某一行的反过来，
  // 行号只有源码那一面有。
  useEffect(() => { if (anchor) setShowSource(anchor.line !== undefined); }, [anchor]);
  const fileAnchor = anchor && anchor.path === path && loadedPath === path ? anchor : null;
  // 换了一份文件就从开头读：滚动容器是同一个元素，不归零就带着上一份的位置。排在 layout
  // 阶段，正文里那次滚到锚点（MarkdownFileBody 的 effect）在它之后。
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (body.current) body.current.scrollTop = 0; }, [loadedPath]);
  const zoom = useZoomLayer({
    zoomed,
    onExit: () => onExitZoom?.(),
    label: `放大查看文件：${shownPath}`,
    className: "zoom-layer--file",
  });
  // 删完这个文件就没得看了，跟着关掉这一格。
  const deletion = useDeleteEntry({ taskId, notify, onDeleted: () => onClose() });

  const reelIndex = reel ? reel.indexOf(path) : -1;
  // 那一串里得真有这一份、且不止一份，才谈得上翻。`indexOf` 每次渲染都算一遍：十几到
  // 上千个路径的数组，比多存一份索引再操心它跟 path 对不对得上便宜。
  const step = onStep && reel && reel.length > 1 && reelIndex >= 0 ? onStep : null;
  // 认「是不是图」先看文件名、再认服务端给的 kind：内容要等一趟请求回来，而翻页键必须在
  // 图还在路上时就管用——连按两下箭头本来就是翻图时最常见的手势，等 kind 回来第一下就丢了。
  const imageish = isImageName(path) || file?.kind === "image";
  useReelKeys(imageish, step ?? undefined);
  const reelUnit = imageish ? "张" : "个";

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    api.taskFile(taskId, path)
      .then((result) => {
        if (!alive) return;
        setFile(result.file);
        setLoadedPath(path);
        setPageUrl(result.pageUrl);
        setPageNotice(result.pageNotice);
      })
      .catch((reason) => {
        if (!alive) return;
        setFile(null);
        setLoadedPath(null);
        setPageUrl(null);
        setPageNotice(null);
        setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [path, taskId]);

  const [openingExternally, setOpeningExternally] = useState(false);
  const openExternally = async () => {
    setOpeningExternally(true);
    try {
      await api.openTaskFile(taskId, path, null);
      notify("已交给本机浏览器打开");
    } catch (reason) {
      notify(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setOpeningExternally(false);
    }
  };

  /** 占满整屏看：网页、PDF。没有就是 null；换文件那一刻手里还是上一份的地址，也不给。 */
  const tabUrl = !viaHub || loadedPath !== path ? null
    : pageUrl ? apiUrl(pageUrl)
    : file?.kind === "pdf" ? api.taskFileRawUrl(taskId, file.path)
    : null;
  const download = () => downloadUrl(api.taskFileDownloadUrl(taskId, path));

  const reveal = async () => {
    setRevealing(true);
    try {
      await api.revealTaskFile(taskId, path);
      notify("已在文件管理器中定位");
    } catch (reason) {
      notify(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setRevealing(false);
    }
  };

  const copyPath = async () => {
    if (!file) return;
    try {
      await navigator.clipboard.writeText(file.absPath);
      notify("已复制文件路径");
    } catch {
      notify("浏览器不允许写剪贴板");
    }
  };

  return zoom.render(
    <div className="file-viewer" aria-label="文件查看">
      {/* 头带只留一行图标，名字都在提示里；不常用的（定位、复制路径、删除）常驻「更多」，
          删除也就不挨着关闭。面板窄到放不下时，前面几颗按先后收进「更多」（见 ViewerBar）。 */}
      <ViewerBar
        title={(
          <div className="file-viewer__title">
            <b>{file?.name ?? path.split("/").pop()}</b>
            <small>{shownPath}{file ? ` · ${formatSize(file.size)}` : ""}</small>
          </div>
        )}
        reel={step && reel ? {
          index: reelIndex,
          total: reel.length,
          // 「‹ 3 / 13 ›」紧挨着文件名：翻的是哪一串，看的就是这个名字在变。
          prev: {
            key: "prev",
            label: `上一${reelUnit}`,
            icon: <CaretLeft size={13} weight="bold" aria-hidden="true" />,
            onClick: () => step(-1),
          },
          next: {
            key: "next",
            label: `下一${reelUnit}`,
            icon: <CaretRight size={13} weight="bold" aria-hidden="true" />,
            onClick: () => step(1),
          },
        } : null}
        actions={[
          // 排在看源码前面：手机上头带放不下时先收后面的，整屏看得留在外面。
          ...(tabUrl ? [{
            key: "tab",
            label: "在新标签页打开",
            icon: <Globe size={14} aria-hidden="true" />,
            onClick: () => void window.open(tabUrl, "_blank", "noopener"),
          }] : []),
          ...(pageUrl || markdown ? [{
            key: "source",
            label: "看源码",
            tip: showSource ? (markdown ? "回到排版" : "回到页面") : "看源码",
            icon: <Code size={14} aria-hidden="true" />,
            pressed: showSource,
            onClick: () => setShowSource((current) => !current),
          }] : []),
          // 沙箱预览做不到完全保真（打包后的 JS 里 fetch("/api/…") 改不动），所以网页多给
          // 一颗直达按钮，而不是让用户到「打开方式」菜单里翻。
          ...(pageUrl && !viaHub ? [{
            key: "browser",
            label: "在浏览器中打开",
            icon: <Globe size={14} aria-hidden="true" />,
            disabled: openingExternally,
            onClick: () => void openExternally(),
          }] : []),
          ...(onOpenDiff ? [{
            key: "diff",
            label: "查看改动",
            icon: <GitDiff size={14} aria-hidden="true" />,
            onClick: onOpenDiff,
          }] : []),
        ]}
        fixed={<OpenWithMenu taskId={taskId} path={path} notify={notify} blocked={blocked} />}
        menu={[
          {
            label: "下载",
            icon: <DownloadSimple size={15} aria-hidden="true" />,
            disabled: !file,
            onPick: download,
          },
          {
            label: "在文件夹中查看",
            icon: <FolderOpen size={15} aria-hidden="true" />,
            disabled: revealing,
            blocked: !!blocked,
            onPick: () => (blocked ? notify(blocked) : void reveal()),
          },
          {
            label: "复制完整路径",
            icon: <Copy size={15} aria-hidden="true" />,
            disabled: !file,
            onPick: () => void copyPath(),
          },
          // 真正的防线是删除确认框。
          ...(delivered ? [] : [{
            label: deletion.preparing ? "准备中…" : "删除文件",
            icon: <Trash size={15} aria-hidden="true" />,
            danger: true,
            disabled: !!deletion.preparing,
            onPick: () => void deletion.ask(path),
          }]),
        ]}
        zoomed={zoomed}
        onToggleZoom={onToggleZoom}
        closeLabel="关闭文件查看"
        onClose={onClose}
      />

      {file?.truncated && (
        <p className="file-viewer__notice">
          <Warning size={12} aria-hidden="true" />
          文件超过 2 MB，只显示了前面一部分。{viaHub ? null : "要看全文请用本机应用打开。"}
          {viaHub && <button type="button" className="file-viewer__notice-action" onClick={download}>下载全文</button>}
        </p>
      )}

      {/* 跑不全的网页当面说清楚，并把外部打开摆在话旁边——不让用户对着一个空壳猜是不是坏了。 */}
      {pageNotice && loadedPath === path && !showSource && (
        <p className="file-viewer__notice">
          <Warning size={12} aria-hidden="true" />
          {pageNotice}{viaHub ? "完整效果要在那台电脑上看。" : null}
          {!viaHub && (
            <button
              type="button"
              className="file-viewer__notice-action"
              disabled={openingExternally}
              onClick={() => void openExternally()}
            >
              在浏览器中打开
            </button>
          )}
        </p>
      )}

      <div className="file-viewer__body" ref={body}>
        {loading && <p className="file-viewer__state"><NaviLoader />正在读取…</p>}
        {error && <p className="file-viewer__state is-error"><Warning size={14} aria-hidden="true" />{error}</p>}
        {!loading && !error && file && (
          <Body taskId={taskId} file={file} anchor={fileAnchor} pageUrl={pageUrl} showSource={showSource} onDownload={viaHub ? download : null} />
        )}
      </div>
      {deletion.dialog}
    </div>,
  );
}
