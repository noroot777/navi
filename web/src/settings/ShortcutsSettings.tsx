// 「设置 → 快捷键」：全应用的键位一览，只读。表在 workspace/shortcutCatalog.ts，新建卡片上那颗
// 「?」读的是同一份；这里是全量那一档（右侧面板逐格列出）。「输入」那组跟着发送键设置走。
import { useComposerSendKey } from "../lib/useComposerSendKey.ts";
import { shortcutGroups } from "../workspace/shortcutCatalog.ts";
import { workspaceModifierLabel } from "../workspace/useWorkspaceShortcuts.ts";
import "./shortcuts-settings.css";

export function ShortcutsSettings() {
  const sendKey = useComposerSendKey();
  const groups = shortcutGroups({ sendKey, mac: workspaceModifierLabel() === "Cmd", variant: "full" });
  return (
    <>
      <header className="settings-heading"><div><h1>快捷键</h1></div></header>
      <div className="shortcuts-grid">
        {groups.map(([name, rows]) => (
          <section key={name} className="settings-section" aria-label={name}>
            <h2>{name}</h2>
            <dl className="settings-card shortcuts-card">
              {rows.map(([what, ...keys]) => (
                <div key={what}><dt>{what}</dt><dd>{keys.map((key) => <kbd key={key}>{key}</kbd>)}</dd></div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </>
  );
}
