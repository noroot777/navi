// 三种任务页共用的导航栏：中间是它现在怎么样，右边是不常用的几个动作。
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Stack } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { canArchive, type TaskListItem } from "@navi/shared";
import { ActionMenu } from "@/components/ActionMenu";
import { StatusMark, wordColor } from "@/components/StatusMark";
import { statusLine } from "@/lib/statusLine";
import { fonts, useTheme } from "@/lib/theme";

export function TaskNav({
  task,
  workers,
  onArchive,
  onUnarchive,
  onDelete,
}: {
  task: TaskListItem;
  workers?: TaskListItem[];
  onArchive: () => void;
  onUnarchive: () => void;
  onDelete: () => void;
}) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  // 团队里的执行者由所属团队归档，这里没有它自己的动作。
  const managed = task.parentId !== null;
  return (
    <>
      <Stack.Screen
        options={{
          title: "",
          headerTitleAlign: "center",
          headerTitle: () => <Status task={task} workers={workers} />,
          headerRight: managed ? undefined : () => (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 16, paddingHorizontal: 6 }}>
              {task.archived ? (
                <Pressable accessibilityRole="button" accessibilityLabel="取消归档" onPress={onUnarchive} hitSlop={12}>
                  <Text style={{ color: theme.ink, fontSize: 15, fontFamily: fonts.bodyMed }}>取消归档</Text>
                </Pressable>
              ) : null}
              <Pressable accessibilityRole="button" accessibilityLabel="更多操作" onPress={() => setOpen(true)} hitSlop={12}>
                <Ionicons name="ellipsis-horizontal" size={22} color={theme.ink} />
              </Pressable>
            </View>
          ),
        }}
      />
      {open ? (
        <ActionMenu
          onClose={() => setOpen(false)}
          items={[
            ...(!task.archived && canArchive(task.status) ? [{ label: "归档任务", onPress: onArchive }] : []),
            { label: "删除任务", danger: true, onPress: onDelete },
          ]}
        />
      ) : null}
    </>
  );
}

function Status({ task, workers }: { task: TaskListItem; workers?: TaskListItem[] }) {
  const theme = useTheme();
  const { indicator, words } = statusLine(task, workers);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 7, maxWidth: 230 }}>
      {indicator && indicator !== "pending" ? <StatusMark indicator={indicator} /> : null}
      <Text numberOfLines={1} style={{ flexShrink: 1, color: theme.muted, fontSize: 14, fontFamily: fonts.bodyMed }}>
        {words.map((word, index) => (
          <Text key={word.text} style={{ color: wordColor(word, theme) }}>{index ? " · " : ""}{word.text}</Text>
        ))}
      </Text>
    </View>
  );
}
