import { useState } from "react";
import type { ProjectView } from "@navi/shared";
import {
  DEFAULT_PROJECT_AVATAR, projectAvatarHash, projectInitial, type ProjectAvatar as Avatar,
} from "@navi/shared/project-avatar";
import { apiPath } from "../lib/apiClient.ts";
import { PROJECT_ICON_COMPONENTS, PatternArt } from "./projectAvatarArt.tsx";

type Size = "dot" | "mini" | "small" | "medium" | "large" | "rail";

// 项目色：头像自己设了就用它，没设按项目 id 算（前六个是彩色，第七个是灰）。
const DEFAULT_TONES = 6;
export function projectTone(project: Pick<ProjectView, "id">, avatar: Avatar): number {
  return "tone" in avatar && avatar.tone !== null ? avatar.tone : projectAvatarHash(project.id) % DEFAULT_TONES;
}

export function projectAvatarImage(projectId: string, src: "repo" | "upload", version: string): string {
  return apiPath(`/projects/${encodeURIComponent(projectId)}/avatar-image?src=${src}&v=${encodeURIComponent(version)}`);
}

const ICON_PX: Record<Size, number> = { dot: 0, mini: 0, small: 11, medium: 12, large: 17, rail: 18 };

// 项目头像（shared/src/project-avatar.ts）：圆角方块里画字、图标、emoji、图案或图片，窄栏、侧栏顶行、任务卡片共用这一份。
// 两种小号不写字：dot = 一颗项目色圆点，给「说一句就够、不能抢戏」的地方（任务模式里的项目分组头）；
// mini = 窄栏文件夹里 2×2 叠着的小方块。图片、图案、emoji 在 mini 里照样画，字和图标只留底色。
// 默认是仓库图标：找得到就用仓库里那张，找不到（或那张读不出来）画衬线首字母。
export function ProjectAvatar({
  project,
  size = "medium",
  avatar: preview,
}: {
  project: Pick<ProjectView, "id" | "name"> & Partial<Pick<ProjectView, "avatar" | "repoIcon">>;
  size?: Size;
  /** 设置页里试着看的那一个，不传就画项目自己的。 */
  avatar?: Avatar;
}) {
  const avatar = preview ?? project.avatar ?? DEFAULT_PROJECT_AVATAR;
  const [broken, setBroken] = useState<string | null>(null);
  const tone = projectTone(project, avatar);
  const base = `workspace-project-avatar workspace-project-avatar--${size} workspace-project-avatar--tone-${tone}`;
  if (size === "dot") return <span className={base} aria-hidden="true" />;

  const image = avatar.kind === "upload"
    ? projectAvatarImage(project.id, "upload", avatar.file)
    : avatar.kind === "repo" && project.repoIcon ? projectAvatarImage(project.id, "repo", project.repoIcon.version) : null;
  if (image && broken !== image) {
    return (
      <span className={`${base} workspace-project-avatar--image`} aria-hidden="true">
        <img src={image} alt="" draggable={false} onError={() => setBroken(image)} />
      </span>
    );
  }
  if (avatar.kind === "pattern") {
    return <span className={`${base} workspace-project-avatar--pattern`} aria-hidden="true"><PatternArt pattern={avatar.pattern} seed={avatar.seed} /></span>;
  }
  if (avatar.kind === "emoji") {
    return <span className={`${base} workspace-project-avatar--emoji`} aria-hidden="true">{avatar.emoji}</span>;
  }
  if (avatar.kind === "icon") {
    const Glyph = PROJECT_ICON_COMPONENTS[avatar.icon];
    return (
      <span className={`${base} workspace-project-avatar--${avatar.look === "mono" ? "mono" : "tint"}`} aria-hidden="true">
        {size !== "mini" && <Glyph size={ICON_PX[size]} weight={size === "rail" || size === "large" ? "regular" : "bold"} />}
      </span>
    );
  }
  // 字：自己设的、或是默认（仓库图标没找到）那一档的衬线首字母。
  const look = avatar.kind === "letter" ? avatar.look : "serif";
  const text = avatar.kind === "letter" && avatar.text ? avatar.text : projectInitial(project.name);
  return (
    <span className={`${base} workspace-project-avatar--${look}${[...text].length > 1 ? " is-two" : ""}`} aria-hidden="true">
      {size === "mini" ? null : text}
    </span>
  );
}
