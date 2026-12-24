import { useCallback, useEffect, useRef, useState } from "react";
import { api, type TaskArtifact, type TaskArtifactsResult } from "../lib/api.ts";
import { formatInstant } from "../task-detail/utils.ts";

// 生成物面板的数据层和措辞。归属怎么判在服务端 `task-artifacts.ts` 顶部。

// 轮询而不是 SSE：来源是任务目录里的文件系统，服务端也不知道 agent 什么时候落了一张图。比「改动」
// 那一格慢一档，这一趟要 fork 好几个 git 进程。面板没开时这个 hook 没挂载，不必另做开关。
const POLL_MS = 8000;

const KIND_LABEL: [TaskArtifact["kind"], string][] = [
  ["image", "图片"], ["page", "网页"], ["doc", "文档"], ["video", "视频"], ["audio", "音频"], ["pdf", "PDF"],
];

export type ArtifactGroup = { label: string; thumbs: boolean; items: TaskArtifact[] };

/**
 * 按类型分节。开工前就有、只是改过的网页和文档单独收在最后：那多半是顺手改的 README、页面源码，
 * 混在前面会把真正做出来的那一份淹掉。图片这类没有「顺手改两行」，重做一张就是新的一张。
 */
export function groupArtifacts(artifacts: readonly TaskArtifact[]): ArtifactGroup[] {
  const touchedUp = (item: TaskArtifact) => !!item.edited && (item.kind === "page" || item.kind === "doc");
  return [
    ...KIND_LABEL.map(([kind, label]) => ({
      label,
      thumbs: kind === "image" || kind === "video",
      items: artifacts.filter((item) => item.kind === kind && !touchedUp(item)),
    })),
    { label: "改过的", thumbs: false, items: artifacts.filter(touchedUp) },
  ].filter((group) => group.items.length > 0);
}

/** 同名的那几个，各自带上够分清彼此的那一小段目录（几个平台各一张 `cover.png`）。不重名的没有。 */
export function telltaleDirs(items: readonly TaskArtifact[]): Map<string, string> {
  const byName = new Map<string, TaskArtifact[]>();
  for (const item of items) byName.set(item.name, [...(byName.get(item.name) ?? []), item]);
  const dirs = new Map<string, string>();
  for (const twins of byName.values()) {
    if (twins.length === 1) continue;
    const tail = (item: TaskArtifact, depth: number) => item.dir.split("/").slice(-depth).join("/");
    const deepest = Math.max(...twins.map((item) => item.dir.split("/").length));
    let left = twins;
    for (let depth = 1; left.length && depth <= deepest; depth += 1) {
      const seen = new Map<string, number>();
      for (const item of twins) seen.set(tail(item, depth), (seen.get(tail(item, depth)) ?? 0) + 1);
      for (const item of left) if (seen.get(tail(item, depth)) === 1 || depth === deepest) dirs.set(item.path, tail(item, depth));
      left = left.filter((item) => !dirs.has(item.path));
    }
  }
  return dirs;
}

const versionOf = ({ revised, unverified }: TaskArtifact) =>
  (revised ? "后来又改过" : unverified ? "当前版本无法核对" : null);

/** 名字后面那几个字：只写跟「它做的、已经提交」不一样的地方。 */
export function stateOf(artifact: TaskArtifact): string | null {
  return versionOf(artifact) ?? { working: "未提交", committed: null, ignored: "未跟踪" }[artifact.origin];
}

/** 拿不准归属的那几条，为什么拿不准。老服务端没给 `doubt` 的按最早那一种解释。 */
function doubtText({ confidence, doubt, alongside, unverified }: TaskArtifact): string | null {
  if (confidence !== "approx") return null;
  switch (doubt) {
    case "concurrent": return `做出来的那一刻 ${alongside?.join("、") || "别的任务"} 也在跑，分不出是谁做的`;
    case "timed": return "多半是命令生成的，只有时间对得上";
    case "version": return `它动过这个文件，但${unverified ? "核对不了现在这份是不是" : "现在这份不是"}它那一版`;
    case "contested": return "别的任务也写过一模一样的内容";
    default: return "那段时间的运行记录不全，时间是估的";
  }
}

/** 指上去才看的：什么状态、在哪个目录、什么时候生成的；拿不准的再加一句为什么。 */
export function artifactFacts(artifact: TaskArtifact): string[] {
  const origin = { working: "未提交", committed: "已提交", ignored: "未纳入版本管理" }[artifact.origin];
  // 拿不准的那几条，下面那句「为什么」里已经说到版本了。
  const version = artifact.confidence === "exact" ? versionOf(artifact) : null;
  const where = [origin, version, artifact.dir || "工作目录根", formatInstant(artifact.mtime)].filter(Boolean).join(" · ");
  return [where, doubtText(artifact)].filter((line): line is string => !!line);
}

export function useTaskArtifacts(taskId: string) {
  const [result, setResult] = useState<TaskArtifactsResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 只管首次加载：轮询时也换成「正在扫描」，面板会一下一下地闪。
  const [loading, setLoading] = useState(true);
  const generation = useRef(0);

  const load = useCallback(async () => {
    const epoch = ++generation.current;
    try {
      const next = await api.taskArtifacts(taskId);
      if (epoch !== generation.current) return;
      setResult(next);
      setError(null);
    } catch (reason) {
      if (epoch !== generation.current) return;
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (epoch === generation.current) setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    setResult(null);
    setError(null);
    setLoading(true);
    void load();
  }, [load]);

  useEffect(() => {
    let running = false;
    const tick = async () => {
      if (document.visibilityState !== "visible" || running) return;
      running = true;
      try { await load(); } finally { running = false; }
    };
    const timer = window.setInterval(() => void tick(), POLL_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [load]);

  return { result, error, loading, refresh: load };
}
