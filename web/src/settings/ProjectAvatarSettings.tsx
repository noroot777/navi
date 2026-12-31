import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ProjectView } from "@navi/shared";
import {
  PROJECT_AVATAR_ICONS, PROJECT_AVATAR_PATTERNS, PROJECT_AVATAR_TONE_COUNT, parseProjectAvatar, projectAbbreviation,
  projectAvatarHash, type ProjectAvatar as Avatar,
} from "@navi/shared/project-avatar";
import { UploadSimple } from "@phosphor-icons/react";
import { api } from "../lib/api.ts";
import { ProjectAvatar } from "../workspace/ProjectAvatar.tsx";
import { patternSeeds, projectTone } from "../workspace/projectAvatarRules.ts";
import "./project-avatar.css";

// 项目设置「头像」一节（样机 docs/demos/bot-sidebar/v5）。上面一排六类，下面是这一类的选项；点了就存，跟开关一样
// 没有「改到一半」。上传的先进附件目录再记文件名，图按项目权限发（server/src/project-avatar.ts）。

type Kind = Avatar["kind"];
const KINDS: { kind: Kind; label: string }[] = [
  { kind: "repo", label: "仓库图标" },
  { kind: "letter", label: "字母" },
  { kind: "icon", label: "图标" },
  { kind: "emoji", label: "Emoji" },
  { kind: "pattern", label: "图案" },
  { kind: "upload", label: "上传" },
];
const EMOJI = ["🧭", "🔌", "🐱", "🔑", "📚", "📱", "📰", "🧪", "✳️", "⚖️", "📝", "🎬", "📦", "🔍", "✂️", "📊", "🚀", "🌿", "⚡", "🎨", "🧠", "🛠️", "🎧", "🍵"];
const PATTERN_LABELS = { bauhaus: "几何", marble: "晕染", pixel: "像素", ring: "同心圆" } as const;
const SEEDS_PER_PATTERN = 6;

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("读不了这个文件"));
    reader.readAsDataURL(file);
  });
}

/** 切到某一类时先给的那一个：按项目 id 挑，十几个项目切过去不会全是同一个图标。 */
function starter(kind: Exclude<Kind, "upload">, project: ProjectView): Avatar {
  const hash = projectAvatarHash(project.id);
  switch (kind) {
    case "repo": return { kind: "repo" };
    case "letter": return { kind: "letter", look: "tint", text: null, tone: null };
    case "icon": return { kind: "icon", look: "tint", icon: PROJECT_AVATAR_ICONS[hash % PROJECT_AVATAR_ICONS.length]!, tone: null };
    case "emoji": return { kind: "emoji", emoji: EMOJI[hash % EMOJI.length]! };
    case "pattern": return { kind: "pattern", pattern: "bauhaus", seed: hash };
  }
}

const same = (a: Avatar, b: Avatar) => JSON.stringify(a) === JSON.stringify(b);

export function ProjectAvatarSettings({ project, onUpdated, notify, canManage }: {
  project: ProjectView;
  onUpdated: (next: ProjectView) => void;
  notify: (message: string) => void;
  canManage: boolean;
}) {
  // 点下去先画出来，存失败再退回去。
  const [shown, setShown] = useState<Avatar>(project.avatar);
  const [tab, setTab] = useState<Kind>(project.avatar.kind);
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const latest = useRef(0);
  useEffect(() => { setShown(project.avatar); setTab(project.avatar.kind); }, [project.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (next: Avatar) => {
    if (same(next, shown)) return;
    const mine = ++latest.current;
    const before = shown;
    setShown(next);
    try {
      // 默认那一档存成 null：以后默认换了，没动过头像的项目跟着换。
      const updated = await api.updateProject(project.id, { avatar: next.kind === "repo" ? null : next });
      if (mine === latest.current) onUpdated(updated);
    } catch (error) {
      if (mine !== latest.current) return;
      setShown(before);
      notify(error instanceof Error ? error.message : "头像保存失败");
    }
  };
  const pickKind = (kind: Kind) => {
    setTab(kind);
    if (kind !== "upload" && kind !== shown.kind) void save(starter(kind, project));
  };
  const upload = async (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) return notify("头像只收图片");
    setUploading(true);
    try {
      const result = await api.uploadFile(await readDataUrl(file), file.name);
      const next = parseProjectAvatar({ kind: "upload", file: result.id });
      if (!next) return notify("头像只收 PNG、JPG、GIF、WebP、SVG");
      await save(next);
    } catch (error) {
      notify(error instanceof Error ? error.message : "上传失败");
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  };

  const option = (avatar: Avatar, label: string, key?: string | number) => (
    <button key={key ?? label} type="button" role="radio" aria-checked={same(avatar, shown)} aria-label={label}
      className={`project-avatar-option${same(avatar, shown) ? " is-on" : ""}`} onClick={() => void save(avatar)}>
      <ProjectAvatar project={project} size="rail" avatar={avatar} />
    </button>
  );
  const tones = (of: (tone: number) => Avatar) => (
    <div className="project-avatar-row" role="radiogroup" aria-label="颜色">
      {Array.from({ length: PROJECT_AVATAR_TONE_COUNT }, (_, tone) => {
        const on = projectTone(project, shown) === tone;
        return <button key={tone} type="button" role="radio" aria-checked={on} aria-label={`颜色 ${tone + 1}`}
          className={`project-avatar-swatch workspace-project-avatar--tone-${tone}${on ? " is-on" : ""}`} onClick={() => void save(of(tone))} />;
      })}
    </div>
  );

  let body: ReactNode = null;
  if (tab === "repo") {
    body = <p className="project-avatar-note">
      {project.repoIcon ? <>用的是仓库里的 <code>{project.repoIcon.path}</code>，换了图这里跟着换。</> : "仓库里没找到 favicon、logo 这类图标，先画衬线首字母。"}
    </p>;
  } else if (tab === "letter" && shown.kind === "letter") {
    const letter = shown;
    body = <>
      <div className="project-avatar-row">
        <LetterInput key={`${project.id}:${letter.text ?? ""}`} value={letter.text} placeholder={project.name.trim().charAt(0).toUpperCase()}
          onCommit={(text) => void save({ ...letter, text })} />
        <button type="button" className="project-avatar-chip" onClick={() => void save({ ...letter, text: null })}>首字母</button>
        <button type="button" className="project-avatar-chip" onClick={() => void save({ ...letter, text: projectAbbreviation(project.name) })}>两字缩写</button>
      </div>
      <div className="project-avatar-row" role="radiogroup" aria-label="样子">
        {option({ ...letter, look: "tint" }, "浅底")}{option({ ...letter, look: "outline" }, "线框")}{option({ ...letter, look: "serif" }, "衬线")}
      </div>
      {letter.look === "tint" && tones((tone) => ({ ...letter, tone }))}
    </>;
  } else if (tab === "icon" && shown.kind === "icon") {
    const icon = shown;
    body = <>
      <div className="project-avatar-grid" role="radiogroup" aria-label="图标">
        {PROJECT_AVATAR_ICONS.map((name) => option({ ...icon, icon: name }, name))}
      </div>
      <div className="project-avatar-row" role="radiogroup" aria-label="样子">
        {option({ ...icon, look: "tint" }, "项目色")}{option({ ...icon, look: "mono" }, "单色")}
      </div>
      {icon.look === "tint" && tones((tone) => ({ ...icon, tone }))}
    </>;
  } else if (tab === "emoji" && shown.kind === "emoji") {
    body = <>
      <div className="project-avatar-grid" role="radiogroup" aria-label="Emoji">
        {EMOJI.map((emoji) => option({ kind: "emoji", emoji }, emoji))}
      </div>
      <div className="project-avatar-row">
        <EmojiInput key={shown.emoji} onCommit={(emoji) => {
          const next = parseProjectAvatar({ kind: "emoji", emoji });
          if (next) void save(next); else notify("只能放一个 emoji");
        }} />
      </div>
    </>;
  } else if (tab === "pattern") {
    const base = projectAvatarHash(project.id);
    body = PROJECT_AVATAR_PATTERNS.map((pattern) => (
      <div key={pattern} className="project-avatar-row" role="radiogroup" aria-label={PATTERN_LABELS[pattern]}>
        <span className="project-avatar-label">{PATTERN_LABELS[pattern]}</span>
        {patternSeeds(base, SEEDS_PER_PATTERN).map((seed) => option({ kind: "pattern", pattern, seed }, `${PATTERN_LABELS[pattern]} ${seed}`, seed))}
      </div>
    ));
  } else if (tab === "upload") {
    body = (
      <button type="button" className="project-avatar-drop" disabled={uploading}
        onClick={() => fileInput.current?.click()}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => { event.preventDefault(); void upload(event.dataTransfer.files[0]); }}>
        {uploading ? "正在上传…" : shown.kind === "upload" ? "换一张图" : "拖一张图进来，或点这里选"}
        <small>PNG、JPG、GIF、WebP、SVG，按正方形裁</small>
      </button>
    );
  }

  return (
    <section className="settings-section"><h2>头像</h2><div className="settings-card">
      <fieldset className="project-avatar-settings" disabled={!canManage}>
        <div className="project-avatar-kinds" role="tablist" aria-label="头像类别">
          {KINDS.map(({ kind, label }) => (
            <button key={kind} type="button" role="tab" aria-selected={tab === kind} className={tab === kind ? "is-on" : undefined} onClick={() => pickKind(kind)}>
              {kind === "upload" && shown.kind !== "upload"
                ? <span className="project-avatar-upload-glyph"><UploadSimple size={16} aria-hidden="true" /></span>
                : <ProjectAvatar project={project} size="rail" avatar={shown.kind === kind ? shown : starter(kind as Exclude<Kind, "upload">, project)} />}
              {label}
            </button>
          ))}
        </div>
        <div className="project-avatar-body">{body}</div>
        <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml" hidden
          onChange={(event) => void upload(event.target.files?.[0])} />
      </fieldset>
    </div></section>
  );
}

// 头像上的字：敲完（失焦或回车）才存，空着 = 首字母。
function LetterInput({ value, placeholder, onCommit }: { value: string | null; placeholder: string; onCommit: (text: string | null) => void }) {
  const [text, setText] = useState(value ?? "");
  const commit = () => { const next = text.trim() || null; if (next !== value) onCommit(next); };
  return <input className="project-avatar-input" value={text} placeholder={placeholder} aria-label="头像上的字（一到两个）" maxLength={4}
    onChange={(event) => setText(event.target.value)} onBlur={commit} onKeyDown={(event) => { if (event.key === "Enter") commit(); }} />;
}

function EmojiInput({ onCommit }: { onCommit: (emoji: string) => void }) {
  const [text, setText] = useState("");
  const commit = () => { if (text.trim()) onCommit(text.trim()); };
  return <input className="project-avatar-input project-avatar-input--wide" value={text} placeholder="或者输入一个，⌃⌘空格打开表情面板" aria-label="自己输入一个 emoji"
    onChange={(event) => setText(event.target.value)} onBlur={commit} onKeyDown={(event) => { if (event.key === "Enter") commit(); }} />;
}
