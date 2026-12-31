// 单飞/团队执行者任务页的**固定头**：标题、谁在做、此刻能按的那一个动作。会话在下面滚，这一块不动。
// 它现在怎么样写在导航栏里（TaskNav）。
import { Pressable, Text, View } from "react-native";
import type { TaskListItem } from "@navi/shared";
import { canStopTask, type RunAction } from "@/lib/taskActions";
import { agoText } from "@/lib/time";
import { fonts, radius, useTheme } from "@/lib/theme";
import { WorkerTeamLink } from "@/components/WorkerTeamLink";

export function TaskDetailHeader({
  task,
  action,
  parentTeamTitle,
  onPrimary,
  onStop,
  onOpenTeam,
}: {
  task: TaskListItem;
  action: RunAction;
  /** 非空 = 这是某个团队派出的执行者，头里给一条回调度台的链接。 */
  parentTeamTitle: string | null;
  onPrimary: () => void;
  onStop: () => void;
  onOpenTeam: () => void;
}) {
  const theme = useTheme();
  const stop = canStopTask(task.status);
  const who = task.executorLabel || task.agentType;
  return (
    <View style={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: 12, gap: 10, borderBottomWidth: 1, borderBottomColor: theme.line }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <View style={{ flex: 1, gap: 3 }}>
          <Text accessibilityRole="header" style={{ color: theme.ink, fontSize: 18, lineHeight: 25, fontFamily: fonts.bodySemi }} numberOfLines={2}>
            {task.title || "无标题"}
          </Text>
          <Text style={{ color: theme.faint, fontSize: 12, lineHeight: 17, fontFamily: fonts.body }} numberOfLines={1}>
            {[who, agoText(task.updatedAt), ...task.labels.map((label) => `#${label}`)].filter(Boolean).join(" · ")}
          </Text>
        </View>
        {/* 点不动的那几种（排队中、等待答复、已完成）导航栏里已经说了，不摆一颗灰键。 */}
        {!task.archived && (stop || action.canClick) ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={stop ? "停止这个任务" : action.label}
            onPress={stop ? onStop : onPrimary}
            style={({ pressed }) => ({
              minHeight: 38,
              justifyContent: "center",
              paddingHorizontal: 16,
              borderRadius: radius.md,
              backgroundColor: stop ? theme.raised : theme.accent,
              opacity: pressed ? 0.7 : 1,
            })}
          >
            <Text style={{ color: stop ? theme.ink : theme.accentFg, fontSize: 14, fontFamily: fonts.bodySemi }}>
              {stop ? "停止" : action.label}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {parentTeamTitle !== null ? <WorkerTeamLink title={parentTeamTitle || "团队调度台"} onPress={onOpenTeam} /> : null}
    </View>
  );
}
