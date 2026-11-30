import { useRef, useState, type ReactNode } from "react";
import { CaretDown, FolderSimple } from "@phosphor-icons/react";
import { useDismissable } from "../lib/useDismissable.ts";
import { ProjectAvatar } from "../workspace/ProjectAvatar.tsx";

export type ProjectPick = ":current" | ":all" | string;

// 看哪些项目：默认只看当前项目（跟着侧栏换），也能勾几个，或者一键全部。
export function RetroProjectPicker({ projects, currentId, picked, followsCurrent, counts, unit, onPick }: {
  projects: { id: string; name: string }[];
  currentId: string | null;
  picked: ReadonlySet<string>;
  /** 「只看当前项目」那一档：侧栏换了项目，这里跟着换。 */
  followsCurrent: boolean;
  counts: ReadonlyMap<string, number>;
  unit: string;
  onPick: (value: ProjectPick) => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useDismissable({ enabled: open, containerRef: box, restoreFocusRef: trigger, onClose: () => setOpen(false) });
  const all = projects.length > 0 && projects.every((project) => picked.has(project.id));
  const current = projects.find((project) => project.id === currentId) ?? null;
  const only = picked.size === 1 ? projects.find((project) => picked.has(project.id)) : undefined;
  const label = all && projects.length > 1 ? "全部项目" : only ? only.name : `${picked.size} 个项目`;
  const row = (value: ProjectPick, checked: boolean, body: ReactNode) => (
    <button key={value} type="button" role="menuitemcheckbox" aria-checked={checked} className={checked ? "is-checked" : ""} onClick={() => onPick(value)}>
      <span className="retro-box" aria-hidden="true" />{body}
    </button>
  );
  return (
    <div className="retro-pick" ref={box}>
      <button ref={trigger} type="button" className={`retro-tool${open ? " is-on" : ""}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <FolderSimple size={14} aria-hidden="true" />
        <span className="retro-pick-label">{label}</span>
        <CaretDown size={10} weight="bold" className="retro-caret" aria-hidden="true" />
      </button>
      {open && (
        <div className="retro-menu" role="menu" aria-label="看哪些项目">
          {current && row(":current", followsCurrent, <><span className="retro-menu-name">只看当前项目</span><span className="retro-menu-aside">{current.name}</span></>)}
          {projects.length > 1 && row(":all", all, <><span className="retro-menu-name">全部项目</span><span className="retro-menu-n">{projects.length}</span></>)}
          <hr />
          {projects.map((project) => row(project.id, picked.has(project.id), (
            <>
              <ProjectAvatar project={project} size="dot" />
              <span className="retro-menu-name">{project.name}</span>
              {project.id === currentId && <span className="retro-menu-aside">当前</span>}
              <span className="retro-menu-n">{counts.get(project.id) ?? 0} {unit}</span>
            </>
          )))}
        </div>
      )}
    </div>
  );
}
