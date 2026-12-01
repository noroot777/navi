import type { AppSettings } from "@navi/shared";
import { Select } from "../components/Select.tsx";
import { chooseRetroMode } from "../retro/retroModeStore.ts";
import { RETRO_MODE_CHOICES } from "../retro/retroModes.ts";
import { useRetroMode } from "../retro/useRetroMode.ts";

// 「工作回顾」那一块的第二行：后台整理开到哪一档。跟回顾页右上角整理状态点开的那三档是同一份设置（retroMode），
// 显示和保存都走同一个单点（retro/retroModeStore.ts，按服务端修订号认新旧）：在途的选择两边都看得到，别的窗口
// 切了档这里跟着变。设置还没读到档位时先用页面读到的那份设置。
export function RetroModeRow({ settings, loading, readOnly, notify }: {
  settings: AppSettings;
  loading: boolean;
  readOnly: boolean;
  notify: (message: string) => void;
}) {
  const setting = useRetroMode({ read: true });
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
        value={setting.mode ?? settings.retroMode}
        disabled={loading || readOnly}
        label="后台整理"
        options={RETRO_MODE_CHOICES}
        onChange={(next) => { void chooseRetroMode(next, notify); }}
      />
    </div>
  );
}
