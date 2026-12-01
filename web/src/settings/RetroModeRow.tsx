import { useRef, useState } from "react";
import type { AppSettings } from "@navi/shared";
import type { RetroMode } from "@navi/shared/retro";
import { Select } from "../components/Select.tsx";
import { api } from "../lib/api.ts";
import { RETRO_MODE_CHOICES } from "../retro/retroModes.ts";

// 「工作回顾」那一块的第二行：后台整理开到哪一档。跟回顾页右上角整理状态点开的那三档是同一份设置（retroMode），
// 两边都直接读写服务端那一份：这边进设置页时现读，那边跟着整理状态（retro.status）重读。
// 点了先按点的显示，存成了交还给设置回执，没存上退回去并提示。
export function RetroModeRow({ settings, loading, readOnly, onSettings, notify }: {
  settings: AppSettings;
  loading: boolean;
  readOnly: boolean;
  onSettings: (next: AppSettings) => void;
  notify: (message: string) => void;
}) {
  const [chosen, setChosen] = useState<RetroMode | null>(null);
  const ticket = useRef(0);
  const change = (next: RetroMode) => {
    const mine = (ticket.current += 1);
    setChosen(next);
    api.patchSettings({ retroMode: next })
      .then(onSettings)
      .catch((error: unknown) => notify(error instanceof Error ? `整理档位没存上：${error.message}` : "整理档位没存上"))
      .finally(() => { if (mine === ticket.current) setChosen(null); });
  };
  return (
    <div className="settings-row">
      <div>
        <b>后台整理</b>
        <small>暂停后新回合也先不整理，重新打开时照常补上；自己点的「重新整理这一天」照做。回顾页右上角的整理状态里也能切</small>
      </div>
      <Select
        value={chosen ?? settings.retroMode}
        disabled={loading || readOnly}
        label="后台整理"
        options={RETRO_MODE_CHOICES}
        onChange={change}
      />
    </div>
  );
}
