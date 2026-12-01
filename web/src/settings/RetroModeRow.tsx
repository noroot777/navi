import type { AppSettings } from "@navi/shared";
import { Select } from "../components/Select.tsx";
import { RETRO_MODE_CHOICES } from "../retro/retroModes.ts";
import { chooseRetroMode, useRetroMode } from "../retro/useRetroMode.ts";

// 「工作回顾」那一块的第二行：后台整理开到哪一档。跟回顾页右上角整理状态点开的那三档是同一份设置（retroMode），
// 显示和保存都走同一个单点（lib/retroMode.ts、retro/useRetroMode.ts）：在途的选择两边都看得到，别的窗口切了档
// 这里跟着变。
export function RetroModeRow({ settings, loading, readOnly, onSettings, notify }: {
  settings: AppSettings;
  loading: boolean;
  readOnly: boolean;
  onSettings: (next: AppSettings) => void;
  notify: (message: string) => void;
}) {
  const setting = useRetroMode();
  const mode = setting.mode ?? settings.retroMode;
  return (
    <div className="settings-row">
      <div>
        <b>后台整理</b>
        <small>
          暂停后新回合也先不整理，重新打开时照常补上；自己点的「重新整理这一天」照做。回顾页右上角的整理状态里也能切
          {setting.stale && <><br />没刷新上（{setting.stale}），眼下是上次读到的那一档，会自己再试。</>}
        </small>
      </div>
      <Select
        value={mode}
        disabled={loading || readOnly}
        label="后台整理"
        options={RETRO_MODE_CHOICES}
        onChange={(next) => { void chooseRetroMode(next, notify).then((saved) => { if (saved) onSettings(saved); }); }}
      />
    </div>
  );
}
