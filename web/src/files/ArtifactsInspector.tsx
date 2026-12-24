import { useState, type ReactNode } from "react";
import {
  ArrowClockwise,
  ArrowSquareOut,
  DownloadSimple,
  File,
  FileVideo,
  Images,
} from "@phosphor-icons/react";
import { useViaHub } from "../auth/authContext.ts";
import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import { api, type TaskArtifact } from "../lib/api.ts";
import { downloadUrl } from "../lib/downloadUrl.ts";
import { InspectorHeadActions } from "../inspector/index.ts";
import { InspButton, InspGo, InspNone, InspNote, InspSec, InspTool } from "../inspector/parts.tsx";
import { formatSize } from "./fileModel.ts";
import { artifactFacts, groupArtifacts, stateOf, telltaleDirs, useTaskArtifacts } from "./artifactModel.ts";

interface PanelProps {
  taskId: string;
  activePath: string | null;
  /** 第二个参数是这一组的全部路径：查看器据此摊开「上一张 / 下一张」。 */
  onOpenFile: (path: string, reel?: readonly string[]) => void;
  notify: (message: string) => void;
}

/**
 * 交给本机应用打开：网页要完整保真、视频要系统播放器时的出口。经 Hub 打开时人不在那台电脑前，
 * 同一个位置换成下载。跟打开那一下是兄弟不是子元素：按钮不能套按钮。
 */
function TakeOut({ taskId, artifact, notify }: Pick<PanelProps, "taskId" | "notify"> & { artifact: TaskArtifact }) {
  const viaHub = useViaHub();
  const open = () => api.openTaskFile(taskId, artifact.path, null).then(
    () => notify("已交给本机应用打开"),
    (reason) => notify(reason instanceof Error ? reason.message : String(reason)),
  );
  return (
    <InspTool
      label={`${viaHub ? "下载" : "用本机应用打开"} ${artifact.name}`}
      className="artifacts__open"
      onClick={() => (viaHub ? downloadUrl(api.taskFileDownloadUrl(taskId, artifact.path)) : void open())}
    >
      {viaHub ? <DownloadSimple aria-hidden="true" /> : <ArrowSquareOut aria-hidden="true" />}
    </InspTool>
  );
}

/** 图片铺原图（缩成方块），视频给一块带播放标记的底；坏了的图退回图标。 */
function ThumbFace({ taskId, artifact }: { taskId: string; artifact: TaskArtifact }) {
  const [broken, setBroken] = useState(false);
  if (artifact.kind === "video") return <FileVideo aria-hidden="true" />;
  if (broken) return <Images aria-hidden="true" />;
  return (
    <img
      className="artifacts__thumb-img"
      // 带上生成时刻：同一个文件名重新渲染过，地址不变浏览器就一直画旧的那张。
      src={`${api.taskFileRawUrl(taskId, artifact.path)}&v=${encodeURIComponent(artifact.mtime ?? "")}`}
      alt=""
      loading="lazy"
      decoding="async"
      onError={() => setBroken(true)}
    />
  );
}

/** 一份产物：缩略图卡片（`thumb`）或者一行。`dir` 只有同名的那几个才给。 */
function ArtifactItem({ artifact, dir, thumb, reel, taskId, activePath, onOpenFile, notify }: PanelProps & {
  artifact: TaskArtifact;
  dir?: string;
  thumb: boolean;
  reel: readonly string[];
}) {
  const tip = useHoverTip({ placement: thumb ? "below" : "left" });
  const active = artifact.path === activePath;
  const facts = artifactFacts(artifact);
  const aside = [dir, stateOf(artifact)].filter(Boolean).join(" · ");
  const size = formatSize(artifact.size);
  return (
    <li className={thumb ? "artifacts__shot" : "artifacts__file"}>
      <button
        type="button"
        className={`artifacts__card ${thumb ? "artifacts__thumb-card" : "insp-go insp-row artifacts__line"}${active ? " is-active" : ""}`}
        aria-label={`打开 ${artifact.path}，${facts.join("，")}`}
        aria-current={active || undefined}
        {...tip.anchorProps}
        onClick={() => onOpenFile(artifact.path, reel)}
      >
        {thumb ? (
          <>
            <span className="artifacts__thumb"><ThumbFace key={artifact.mtime} taskId={taskId} artifact={artifact} /></span>
            <span className="insp-cut artifacts__name">{artifact.name}</span>
            <small className="insp-cut artifacts__facts">{aside && `${aside} · `}{size}</small>
          </>
        ) : (
          <>
            <File aria-hidden="true" />
            <span className="insp-cut">{artifact.name}</span>
            {aside && <span className="insp-cut artifacts__from">{aside}</span>}
            <span className="insp-meta">{size}</span>
          </>
        )}
      </button>
      <HoverTip at={tip.at}>{facts.map((line) => <div key={line}>{line}</div>)}</HoverTip>
      <TakeOut taskId={taskId} artifact={artifact} notify={notify} />
    </li>
  );
}

/** 一份清单按类型分节铺开。翻页也只在同一节里翻：图片跟图片、网页跟网页。 */
function ArtifactGroups({ artifacts, ...panel }: PanelProps & { artifacts: readonly TaskArtifact[] }) {
  return groupArtifacts(artifacts).map(({ label, thumbs, items }) => {
    const reel = items.map((item) => item.path);
    const dirs = telltaleDirs(items);
    return (
      <section key={label} className="artifacts__group" aria-label={label}>
        <InspSec count={items.length}>{label}</InspSec>
        <ul className={thumbs ? "artifacts__thumbs" : "artifacts__list"}>
          {items.map((artifact) => (
            <ArtifactItem key={artifact.path} {...panel} artifact={artifact} dir={dirs.get(artifact.path)} thumb={thumbs} reel={reel} />
          ))}
        </ul>
      </section>
    );
  });
}

/** 折起来的一栏。`startOpen` 只管没点过的时候。 */
function Fold({ label, count, startOpen = false, children }: {
  label: string;
  count?: number;
  startOpen?: boolean;
  children: ReactNode;
}) {
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? startOpen;
  return (
    <section className="artifacts__fold">
      <InspGo aria-expanded={open} meta={count} onClick={() => setChosen(!open)}>{label}</InspGo>
      {open && children}
    </section>
  );
}

/**
 * 「这个任务做出来了什么」——图片、网页、音视频、PDF、文档。
 *
 * 跟旁边两格不是同一个问题：「文件」是目录里现在有什么，「改动」是代码改了哪几行。一张生成的图在
 * 前者里是几十行中的一行、在后者里是一句 `Binary files differ`，两边都等于没有。
 */
export function ArtifactsInspector(panel: PanelProps) {
  const { taskId } = panel;
  const { result, error, loading, refresh } = useTaskArtifacts(taskId);
  const [refreshing, setRefreshing] = useState(false);
  const artifacts = result?.artifacts ?? [];
  const confirmed = artifacts.filter((artifact) => artifact.confidence !== "approx");
  const doubtful = artifacts.filter((artifact) => artifact.confidence === "approx");
  const caveats = [...(result?.incomplete ?? []), ...(result?.truncated ? ["产物太多，只列出了最近的一批"] : [])];

  const reload = async () => {
    setRefreshing(true);
    try { await refresh(); } finally { setRefreshing(false); }
  };

  return (
    <div className="insp-pane artifacts" aria-label="任务生成物">
      <InspectorHeadActions>
        <InspTool label="重新扫描生成物" disabled={refreshing} onClick={() => void reload()}>
          <ArrowClockwise aria-hidden="true" />
        </InspTool>
      </InspectorHeadActions>

      {error && (
        <InspNote tone="bad" role="alert" action={<InspButton size="sm" disabled={refreshing} onClick={() => void reload()}>重试</InspButton>}>
          {error}
        </InspNote>
      )}
      {/* 某一路线索没读成，其余几路照常列出来。 */}
      {result?.error && <InspNote tone="warn" role="status">{result.error}</InspNote>}

      {loading && !result && <InspNone>正在扫描…</InspNone>}
      {result && !error && !artifacts.length && (
        <InspNone>{result.since ? "还没有可以直接看的产物。" : "这个任务还没跑过。"}</InspNone>
      )}

      <ArtifactGroups {...panel} artifacts={confirmed} />

      {/* 候选可能有几百个，摊开会把真正做出来的淹了；一个确定的都没有时，没什么可淹的，直接摊开。 */}
      {doubtful.length > 0 && (
        <Fold key={`doubtful:${taskId}`} label="拿不准归属的" count={doubtful.length} startOpen={!confirmed.length}>
          <ArtifactGroups {...panel} artifacts={doubtful} />
        </Fold>
      )}
      {/* 「读成了但没读完」必须说出来：空清单和「它什么都没做出来」长得一样。 */}
      {caveats.length > 0 && (
        <Fold key={`caveats:${taskId}`} label="清单可能不准">
          <ul className="artifacts__caveats">{caveats.map((reason) => <li key={reason}>{reason}</li>)}</ul>
        </Fold>
      )}
    </div>
  );
}
