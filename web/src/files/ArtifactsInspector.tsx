import { useState, type ReactNode } from "react";
import { ArrowClockwise, ArrowSquareOut, DownloadSimple, File, FileVideo, FolderOpen, Images } from "@phosphor-icons/react";
import { useViaHub } from "../auth/authContext.ts";
import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import { PreviewableImageLink } from "../components/ImagePreview.tsx";
import { openLocalPath } from "../components/markdownPolicy.ts";
import { api, type TaskArtifact } from "../lib/api.ts";
import { apiPath } from "../lib/apiClient.ts";
import { downloadUrl } from "../lib/downloadUrl.ts";
import { InspectorHeadActions, useInspectorNav } from "../inspector/index.ts";
import { InspButton, InspNone, InspNote, InspSec, InspTool } from "../inspector/parts.tsx";
import { artifactFacts, groupArtifacts, stateOf, telltaleDirs, useTaskArtifacts } from "./artifactModel.ts";

interface PanelProps {
  taskId: string;
  activePath: string | null;
  /** 正摊着的那一份在哪个任务那边；`null` = 就是这个任务。 */
  activeOwner: string | null;
  /** 第二个参数是这一组的全部路径：查看器据此摊开「上一张 / 下一张」。 */
  onOpenFile: (path: string, reel?: readonly string[], owner?: string | null) => void;
  notify: (message: string) => void;
}

type ItemProps = PanelProps & { artifact: TaskArtifact; localOpen: boolean };

/** 从哪个任务的工作目录里读它。 */
const homeOf = (taskId: string, { owner }: TaskArtifact) => owner?.taskId ?? taskId;

const copyUrl = (artifact: TaskArtifact) => (artifact.copy ? apiPath(`/uploads/${encodeURIComponent(artifact.copy)}`) : null);

/** 工作目录外面的：本机程序打得开就打开，打不开就在文件夹里指给人看。 */
const openOutside = (taskId: string, { path, outside }: TaskArtifact): Promise<unknown> =>
  (outside!.openable ? openLocalPath(path) : api.revealTaskArtifact(taskId, path));

/**
 * 交给本机应用打开：网页要完整保真、视频要系统播放器时的出口。经 Hub 打开时人不在那台电脑前，
 * 同一个位置换成下载。跟打开那一下是兄弟不是子元素：按钮不能套按钮。
 */
function TakeOut({ taskId, artifact, localOpen, notify }: ItemProps) {
  const viaHub = useViaHub();
  const { path, name, outside, state } = artifact;
  if (state === "missing" || (outside && !localOpen)) return null;
  const folder = !!outside && !outside.openable;
  const open = () => (outside ? openOutside(taskId, artifact) : api.openTaskFile(homeOf(taskId, artifact), path, null)).then(
    () => { if (!folder) notify("已交给本机应用打开"); },
    (reason) => notify(reason instanceof Error ? reason.message : String(reason)),
  );
  return (
    <InspTool
      label={`${folder ? "在文件夹中显示" : viaHub ? "下载" : "用本机应用打开"} ${name}`}
      className="artifacts__open"
      onClick={() => (viaHub ? downloadUrl(api.taskFileDownloadUrl(homeOf(taskId, artifact), path)) : void open())}
    >
      {folder ? <FolderOpen aria-hidden="true" /> : viaHub ? <DownloadSimple aria-hidden="true" /> : <ArrowSquareOut aria-hidden="true" />}
    </InspTool>
  );
}

/** 图片铺原图（缩成方块），视频给一块带播放标记的底；坏了的、摊不开的退回图标。 */
function ThumbFace({ taskId, artifact }: { taskId: string; artifact: TaskArtifact }) {
  const [broken, setBroken] = useState(false);
  if (artifact.kind === "video") return <FileVideo aria-hidden="true" />;
  const src = copyUrl(artifact) ?? (artifact.outside || artifact.state === "missing" ? null
    // 带上修改时刻：同一个文件名重新渲染过，地址不变浏览器就一直画旧的那张。
    : `${api.taskFileRawUrl(homeOf(taskId, artifact), artifact.path)}&v=${encodeURIComponent(artifact.mtime ?? "")}`);
  if (broken || !src) return <Images aria-hidden="true" />;
  return <img className="artifacts__thumb-img" src={src} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)} />;
}

/** 一份成品：缩略图卡片（`thumb`）或者一行。`dir` 只有同名的那几个才给。 */
function ArtifactItem({ dir, thumb, reel, ...props }: ItemProps & { dir?: string; thumb: boolean; reel: readonly string[] }) {
  const { artifact, taskId, activePath, activeOwner, localOpen, onOpenFile, notify } = props;
  const tip = useHoverTip({ placement: thumb ? "below" : "left" });
  const { path, name, note, outside, owner } = artifact;
  const state = stateOf(artifact);
  const facts = artifactFacts(artifact);
  const active = path === activePath && (owner?.taskId ?? null) === activeOwner;
  const copy = copyUrl(artifact);
  const dead = !copy && (artifact.state === "missing" || (!!outside && !localOpen));
  const open = () => {
    if (dead) return;
    if (!outside) return onOpenFile(path, reel, owner?.taskId);
    void openOutside(taskId, artifact).catch((reason: unknown) => notify(reason instanceof Error ? reason.message : String(reason)));
  };
  const face = thumb ? (
    <>
      <span className="artifacts__thumb"><ThumbFace key={artifact.mtime} taskId={taskId} artifact={artifact} /></span>
      <span className="insp-cut artifacts__name">{name}</span>
      {(note || dir || state) && <small className="insp-cut artifacts__note">{[state, dir, note].filter(Boolean).join(" · ")}</small>}
    </>
  ) : (
    <>
      <File aria-hidden="true" />
      <span className="artifacts__text">
        <span className="insp-cut artifacts__name">{name}{dir && <small className="artifacts__from">{dir}</small>}</span>
        {note && <small className="insp-cut artifacts__note">{note}</small>}
      </span>
      {state && <span className="insp-meta">{state}</span>}
    </>
  );
  const shared = {
    className: `artifacts__card ${thumb ? "artifacts__thumb-card" : "insp-go insp-row artifacts__line"}${active ? " is-active" : ""}`,
    "aria-label": `打开 ${path}，${[state, ...facts].filter(Boolean).join("，")}`,
    ...tip.anchorProps,
  };
  return (
    <li className={thumb ? "artifacts__shot" : "artifacts__file"}>
      {copy ? (
        <PreviewableImageLink {...shared} src={copy} href={copy} alt={name}>{face}</PreviewableImageLink>
      ) : (
        <button type="button" {...shared} aria-current={active || undefined} aria-disabled={dead || undefined} onClick={open}>{face}</button>
      )}
      <HoverTip at={tip.at}>{facts.map((line) => <div key={line}>{line}</div>)}</HoverTip>
      <TakeOut {...props} />
    </li>
  );
}

/**
 * 「这个任务交出来了什么」——它交付时列的、和回复里给出的图片、视频、网页、文档。
 *
 * 跟旁边两格不是同一个问题：「文件」是目录里现在有什么，「改动」是代码改了哪几行。一张生成的图在
 * 前者里是几十行中的一行、在后者里是一句 `Binary files differ`，两边都等于没有。
 */
export function ArtifactsInspector(panel: PanelProps) {
  const { result, error, loading, refresh } = useTaskArtifacts(panel.taskId);
  const [refreshing, setRefreshing] = useState(false);
  const nav = useInspectorNav();
  const artifacts = result?.artifacts ?? [];

  const reload = async () => {
    setRefreshing(true);
    try { await refresh(); } finally { setRefreshing(false); }
  };
  const toFiles: ReactNode = nav && <InspButton size="sm" onClick={() => nav.openTab("files")}>去文件里找</InspButton>;

  return (
    <div className="insp-pane artifacts" aria-label="任务生成物">
      <InspectorHeadActions>
        <InspTool label="重新读取生成物" disabled={refreshing} onClick={() => void reload()}>
          <ArrowClockwise aria-hidden="true" />
        </InspTool>
      </InspectorHeadActions>

      {error && (
        <InspNote tone="bad" role="alert" action={<InspButton size="sm" disabled={refreshing} onClick={() => void reload()}>重试</InspButton>}>
          {error}
        </InspNote>
      )}
      {loading && !result && <InspNone>正在读取…</InspNone>}
      {result && !error && !artifacts.length && <InspNone action={toFiles}>这个任务没有交出成品文件。</InspNone>}

      {groupArtifacts(artifacts).map(({ label, thumbs, items }) => {
        // 翻页只在同一节里翻：图片跟图片、网页跟网页，而且在同一个工作目录里。中间栏摊不开的不进这一串。
        const reelOf = ({ owner }: TaskArtifact) => items
          .filter((item) => !item.outside && item.state !== "missing" && item.owner?.taskId === owner?.taskId).map((item) => item.path);
        const dirs = telltaleDirs(items);
        return (
          <section key={label} className="artifacts__group" aria-label={label}>
            <InspSec count={items.length}>{label}</InspSec>
            <ul className={thumbs ? "artifacts__thumbs" : "artifacts__list"}>
              {items.map((artifact) => (
                <ArtifactItem key={`${artifact.owner?.taskId ?? ""}:${artifact.path}`} {...panel} artifact={artifact} localOpen={!!result?.localOpen} dir={dirs.get(artifact)} thumb={thumbs} reel={reelOf(artifact)} />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
