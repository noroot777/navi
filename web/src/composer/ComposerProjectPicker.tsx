import type { ProjectView } from "@navi/shared";
import { Select } from "../components/Select.tsx";
import { ProjectAvatar } from "../workspace/ProjectAvatar.tsx";

/**
 * 新建框标题行上的「建到哪个项目」（单栏布局，docs/bots.md §7）。单栏的「新建…」跨所有项目，打开时在这里
 * 选，缺省是上次用的那个；窄栏下侧栏只属于一个项目，标题行照旧只写名字。
 */
export function ComposerProjectPicker({ project, projects, disabled, onChange }: {
  project: ProjectView;
  projects: ProjectView[];
  disabled?: boolean;
  onChange: (projectId: string) => void;
}) {
  return (
    <Select
      className="composer-project-picker"
      size="compact"
      label="新建到哪个项目"
      value={project.id}
      options={projects.map((item) => ({ value: item.id, label: item.name }))}
      display={<><ProjectAvatar project={project} /><b>{project.name}</b></>}
      filterable={projects.length > 8}
      filterPlaceholder="筛选项目…"
      disabled={disabled}
      onChange={(value) => { if (value !== project.id) onChange(value); }}
    />
  );
}
