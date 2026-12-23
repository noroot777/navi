import type { SidebarLayout } from "@navi/shared";
import { api } from "../lib/api.ts";
import { useRovingChoice } from "../lib/useRovingChoice.ts";
import { useSidebarLayout } from "../lib/sidebarLayout.ts";

// 侧栏布局两档（docs/bots.md §7）。自己读、自己存，同配色那颗开关：点下去由 settingsSync 立刻把在途的
// 那一档推给 sidebarLayout.ts，侧栏当场换；保存失败时退回服务端确认过的那一档。
const CHOICES: { value: SidebarLayout; label: string }[] = [
  { value: "rail", label: "窄栏" },
  { value: "single", label: "单栏" },
];
const VALUES = CHOICES.map((choice) => choice.value);

export function SidebarLayoutChoice({ notify, disabled }: { notify: (message: string) => void; disabled: boolean }) {
  const layout = useSidebarLayout();
  const pick = (next: SidebarLayout) => {
    if (next === layout) return;
    api.patchSettings({ sidebarLayout: next }).catch((error) =>
      notify(error instanceof Error ? error.message : "侧栏布局保存失败"));
  };
  const { groupProps, itemProps } = useRovingChoice(VALUES, layout, pick);
  return (
    <div className="ui-tabs" {...groupProps} aria-label="侧栏布局">
      {CHOICES.map(({ value, label }) => (
        <button key={value} type="button" disabled={disabled} {...itemProps(value)} onClick={() => pick(value)}>{label}</button>
      ))}
    </div>
  );
}
