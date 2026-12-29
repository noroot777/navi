import { extname } from "node:path";

// 「哪些文件算成品」——拿来看、不是拿来读 diff 的那几类。生成物面板和「用本机程序打开」那道白名单
// 共用这一张表。文档（Markdown、Office）也算：方案、报告、说明是拿来读的。

export type ArtifactKind = "image" | "video" | "audio" | "page" | "pdf" | "doc" | "file";

const KIND_BY_EXTENSION = new Map<string, ArtifactKind>([
  ...["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "svg", "heic", "tif", "tiff"]
    .map((ext) => [ext, "image"] as const),
  ...["mp4", "mov", "webm", "mkv", "avi", "m4v", "ogv"].map((ext) => [ext, "video"] as const),
  ...["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "aiff"].map((ext) => [ext, "audio"] as const),
  ...["html", "htm"].map((ext) => [ext, "page"] as const),
  ["pdf", "pdf"],
  ...["md", "markdown", "docx", "doc", "xlsx", "xls", "pptx", "ppt", "odt", "ods", "odp", "rtf"]
    .map((ext) => [ext, "doc"] as const),
] as const satisfies readonly (readonly [string, ArtifactKind])[]);

/** 认得出预览办法的才给类型；其余的是 null（能不能算成品见 reply-files.ts）。 */
export function kindOf(path: string): ArtifactKind | null {
  return KIND_BY_EXTENSION.get(extname(path).replace(/^\./, "").toLowerCase()) ?? null;
}
