import { useEffect, useState } from "react";
import type { ProjectView, TaskListItem } from "@navi/shared";
import type { BotView } from "@navi/shared/bot";
import type { Notify } from "../lib/notify.ts";
import { BotConversation } from "./BotConversation.tsx";
import { BotSettingsDialog } from "./BotSettingsDialog.tsx";
import { BotTop, type BotPanelKind } from "./BotSidebarPanel.tsx";
import { useBotUnread } from "./useBotUnread.ts";

// 工作区里「选中了一个 Bot」那一摊（docs/bots.md §7）：侧栏那一栏的接线、主区的对话页、设置框。
// 选中谁、开着哪条任务仍归 WorkspaceShell 管；这里只管 Bot 自己的面板和设置。
//
// 面板（搜索 / 记忆 / 定时）开在对话旁边：人在它派的任务页或工作回顾里点了工具条，先回到对话再打开。
export function useBotWorkspace({ botId, bots, taskId, retroOpen, covered, single, projects, allTasks, selectBot, selectTask, openRetro, upsertBot, removeBot, notify }: {
  botId: string | null;
  bots: BotView[];
  taskId: string | null;
  retroOpen: boolean;
  /** 设置页、Git 工作台整页盖在上面：对话页没露出来，Bot 说完了不算看过。 */
  covered: boolean;
  /** 单栏布局：没有 Bot 那一栏，顶行和工具条摆到对话页顶上。 */
  single: boolean;
  projects: ProjectView[];
  allTasks: TaskListItem[];
  selectBot: (botId: string) => void;
  selectTask: (task: TaskListItem) => void;
  openRetro: () => void;
  upsertBot: (bot: BotView) => void;
  removeBot: (botId: string) => void;
  notify: Notify;
}) {
  const bot = botId ? bots.find((item) => item.id === botId) ?? null : null;
  const [panel, setPanel] = useState<BotPanelKind | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  useEffect(() => { setPanel(null); setSettingsOpen(false); }, [botId]);
  const onConversationPage = !!bot && !taskId && !retroOpen;
  const unread = useBotUnread(bots, onConversationPage && !covered ? botId : null);

  const onPanel = (kind: BotPanelKind) => {
    if (!botId) return;
    if (!onConversationPage) {
      selectBot(botId);
      setPanel(kind);
    } else {
      setPanel((current) => current === kind ? null : kind);
    }
  };
  const sidebar = {
    panel,
    onConversation: () => { if (botId) selectBot(botId); },
    onPanel,
    onSettings: () => setSettingsOpen(true),
    onTask: selectTask,
  };
  const header = single && bot ? (
    <header className="bot-page-bar">
      <BotTop bot={bot} panel={panel} retroOpen={false} onPanel={onPanel} onRetro={openRetro} onSettings={() => setSettingsOpen(true)} />
    </header>
  ) : undefined;
  const main = bot && (
    <BotConversation bot={bot} header={header} projects={projects} allTasks={allTasks} panel={panel} onPanel={setPanel}
      onOpenTask={selectTask} onBotUpdated={upsertBot} notify={notify} />
  );
  const overlays = bot && settingsOpen && (
    <BotSettingsDialog bot={bot} projects={projects} notify={notify} onClose={() => setSettingsOpen(false)} onSaved={upsertBot}
      onDeleted={(deletedId) => { setSettingsOpen(false); removeBot(deletedId); notify(`已删除 ${bot.name}`); }} />
  );
  return { bot, sidebar, main, overlays, unread };
}
