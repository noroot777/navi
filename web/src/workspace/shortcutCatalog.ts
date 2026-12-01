// 全应用快捷键的那张表。两处在读它：新建卡片上那颗「?」（composer/ComposerShortcutHelp.tsx）
// 和「设置 → 快捷键」（settings/ShortcutsSettings.tsx）。键名一律从各自的单点取（发送键设置、
// G 一族、Inspector 的 I 前缀、会话输入导航、随手记），改了那边这里跟着变，两处不会各写一份、
// 写着一个按不出来的键。
import type { ComposerSendKey } from "@navi/shared";
import { CONVERSATION_INPUTS_SHORTCUT } from "../components/conversationInputNav.ts";
import { INSPECTOR_SHORTCUT_PREFIX, INSPECTOR_SHORTCUT_TITLES } from "../inspector/shortcuts.ts";
import { GO_CHORD_KEYS, GO_CHORD_PREFIX } from "./goChord.ts";
import { NEW_NOTE_SHORTCUT } from "./useWorkspaceShortcuts.ts";

export type ShortcutRow = [what: string, ...keys: string[]];
export type ShortcutGroup = [name: string, rows: ShortcutRow[]];

/**
 * popover：卡片上那颗「?」，地方小，右侧面板只写一行「I 字母」；它自己能用 ⌘/ 开合，也列上。
 * full：设置页，右侧面板逐格列全；⌘/ 只在新建卡片上认，这里不列。
 */
export function shortcutGroups({ sendKey, mac, variant }: {
  sendKey: ComposerSendKey;
  mac: boolean;
  variant: "popover" | "full";
}): ShortcutGroup[] {
  const mod = (key: string) => (mac ? `⌘${key}` : `Ctrl ${key}`);
  const enter = sendKey === "enter";
  const go = (key: string): string[] => [GO_CHORD_PREFIX.toUpperCase(), key.toUpperCase()];
  const inspector = INSPECTOR_SHORTCUT_PREFIX.toUpperCase();
  const groups: ShortcutGroup[] = [
    ["输入", [
      ["调用技能", "/"],
      ["叫人，或引用文件", "@"],
      ["换行", enter ? "⇧↵" : "↵"],
      [variant === "popover" ? "创建并运行" : "发送", enter ? "↵" : mod("↵")],
    ]],
    ["任务", [["新建任务", "C"], ["随手记", NEW_NOTE_SHORTCUT.toUpperCase()], ["运行", "⇧R"], ["上一条 / 下一条", "K", "J"], ["任务列表", "F"]]],
    ["跳转", [["全局跳转", mod("K")], ["我说过的话", "R"], ["任务模式", ...go(GO_CHORD_KEYS.taskMode)], ["设置", ...go(GO_CHORD_KEYS.settings)],
      ["常用命令", ...go(GO_CHORD_KEYS.commands)], ["终端", ...go(GO_CHORD_KEYS.terminal)], ["工作回顾", ...go(GO_CHORD_KEYS.retro)]]],
    ["面板", [
      ...(variant === "popover" ? [["右侧面板", inspector, "字母"] as ShortcutRow] : []),
      ["会话输入导航", CONVERSATION_INPUTS_SHORTCUT.toUpperCase()],
      ["关闭", "Esc"],
      ...(variant === "popover" ? [["快捷键", mod("/")] as ShortcutRow] : []),
    ]],
  ];
  if (variant === "full") {
    groups.push(["右侧面板", Object.entries(INSPECTOR_SHORTCUT_TITLES).map(([key, title]): ShortcutRow => [title, inspector, key.toUpperCase()])]);
  }
  return groups;
}
