// 新建卡片上那颗「?」：快捷键帮助。原来面板底下那行小字（/ 调用技能 · @ 引用项目文件 · 回车创建）
// 收进这里「输入」一组，其余是全应用现有的键位。表本身在 workspace/shortcutCatalog.ts，
// 「设置 → 快捷键」读的是同一份。
// ⌘/（Ctrl+/）在卡片挂着时也能开合它。
import { useEffect, useState } from "react";
import { Question } from "@phosphor-icons/react";
import { useComposerSendKey } from "../lib/useComposerSendKey.ts";
import { shortcutGroups } from "../workspace/shortcutCatalog.ts";
import { workspaceModifierLabel } from "../workspace/useWorkspaceShortcuts.ts";
import { ComposerPopover } from "./ComposerPopover.tsx";

export function ComposerShortcutHelp() {
  const [open, setOpen] = useState(false);
  const sendKey = useComposerSendKey();
  const mac = workspaceModifierLabel() === "Cmd";
  const groups = shortcutGroups({ sendKey, mac, variant: "popover" });
  const shortcut = mac ? "⌘/" : "Ctrl /";
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "/" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      event.preventDefault();
      setOpen((value) => !value);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  return (
    <ComposerPopover tone="opt" iconOnly plain label="快捷键" shortcut={shortcut} open={open} onOpenChange={setOpen}
      panelClassName="composer-help" trigger={<Question size={15} />}>
      <div className="composer-help-grid">
        {groups.map(([name, rows]) => (
          <section key={name} aria-label={name}>
            <h3>{name}</h3>
            <dl>{rows.map(([what, ...keys]) => <div key={what}><dt>{what}</dt><dd>{keys.map((key) => <kbd key={key}>{key}</kbd>)}</dd></div>)}</dl>
          </section>
        ))}
      </div>
    </ComposerPopover>
  );
}
