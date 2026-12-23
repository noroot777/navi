import { ColorThemeChoice } from "../components/ColorThemeChoice.tsx";
import { useSettingsReady } from "../lib/useSettingsReady.ts";
import { SidebarLayoutChoice } from "./SidebarLayoutChoice.tsx";
import { TypographyRows } from "./TypographyRows.tsx";

// 设置页里的「外观」一块。个人面(PERSONAL_SETTING_KEYS):同一台机器上两个人各看各的。
// 侧栏最底下那一行还有一颗同样的开关(ColorThemeMenu),两处是同一份偏好。
export function ColorThemeCard({ notify }: { notify: (message: string) => void }) {
  const disabled = !useSettingsReady();
  return (
    // data-settings-anchor：文案里的「设置 → 默认规则 → 外观」照着它落点（见 sections.ts）。
    <section className="settings-section" data-settings-anchor="appearance">
      <h2>外观</h2>
      <div className="settings-card">
        <div className="settings-row">
          <div>
            <b>深浅色</b>
            <small>跟随系统时，系统切换深浅色页面跟着切换。</small>
          </div>
          <ColorThemeChoice notify={notify} disabled={disabled} />
        </div>
        <TypographyRows notify={notify} disabled={disabled} />
        <div className="settings-row">
          <div>
            <b>侧栏布局</b>
            <small>窄栏：最左一条选 Bot 或项目，侧栏只放选中的那个。单栏：Bot 和全部项目放在同一栏里。</small>
          </div>
          <SidebarLayoutChoice notify={notify} disabled={disabled} />
        </div>
      </div>
    </section>
  );
}
