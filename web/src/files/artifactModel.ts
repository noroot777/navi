import { useCallback, useEffect, useRef, useState } from "react";
import { api, type TaskArtifact, type TaskArtifactsResult } from "../lib/api.ts";
import { formatInstant } from "../task-detail/utils.ts";
import { formatSize } from "./fileModel.ts";

// 生成物面板的数据层和措辞。清单从哪来在服务端 `task-artifacts.ts` 顶部。

// 轮询而不是 SSE：清单里的文件随时可能被改、被删，服务端也不会知道。面板没开时这个 hook 没挂载，
// 不必另做开关。
const POLL_MS = 8000;

const KIND_LABEL: [TaskArtifact["kind"], string][] = [
  ["image", "图片"], ["video", "视频"], ["page", "网页"], ["doc", "文档"], ["pdf", "PDF"], ["audio", "音频"], ["file", "其他"],
];

export type ArtifactGroup = { label: string; thumbs: boolean; items: TaskArtifact[] };

export function groupArtifacts(artifacts: readonly TaskArtifact[]): ArtifactGroup[] {
  return KIND_LABEL.map(([kind, label]) => ({
    label,
    thumbs: kind === "image" || kind === "video",
    items: artifacts.filter((item) => item.kind === kind),
  })).filter((group) => group.items.length > 0);
}

/**
 * 同名的那几个，各自带上够分清彼此的那一小段目录（几个平台各一张 `cover.png`）。不重名的没有。
 * 目录也一样的（团队里两个人在各自的工作目录交了同一个路径）就写是谁交的。
 */
export function telltaleDirs(items: readonly TaskArtifact[]): Map<TaskArtifact, string> {
  const byName = new Map<string, TaskArtifact[]>();
  for (const item of items) byName.set(item.name, [...(byName.get(item.name) ?? []), item]);
  const dirs = new Map<TaskArtifact, string>();
  for (const twins of byName.values()) {
    if (twins.length === 1) continue;
    const tail = (item: TaskArtifact, depth: number) => item.dir.split("/").slice(-depth).join("/");
    const deepest = Math.max(...twins.map((item) => item.dir.split("/").length));
    let left = twins;
    for (let depth = 1; left.length && depth <= deepest; depth += 1) {
      const seen = new Map<string, number>();
      for (const item of twins) seen.set(tail(item, depth), (seen.get(tail(item, depth)) ?? 0) + 1);
      for (const item of left) if (seen.get(tail(item, depth)) === 1) dirs.set(item, tail(item, depth));
      left = left.filter((item) => !dirs.has(item));
    }
    for (const item of left) dirs.set(item, item.by ?? item.dir);
  }
  return dirs;
}

/** 跟交出来的时候不一样，才有这几个字。 */
export const stateOf = ({ state, partial }: TaskArtifact): string | null =>
  (state === "missing" ? "已不在" : partial ? "没存全" : state === "changed" ? "后来改过" : null);

/** 指上去才看的：完整说明（行里可能截断了）、在哪个目录、多大、什么时候的。 */
export function artifactFacts(artifact: TaskArtifact): string[] {
  const { note, dir, size, mtime, by, state, kept, partial } = artifact;
  return [note ?? "", partial ? "引用的文件太多、太大或者读不了，只存下了一部分" : "", state === "changed" && kept ? "打开的是交付时的那一份" : "", [by ?? "", dir, size === null ? "" : formatSize(size), mtime ? formatInstant(mtime) : ""].filter(Boolean).join(" · ")].filter(Boolean);
}

export function useTaskArtifacts(taskId: string) {
  const [result, setResult] = useState<TaskArtifactsResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 只管首次加载：轮询时也换成「正在读取」，面板会一下一下地闪。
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
