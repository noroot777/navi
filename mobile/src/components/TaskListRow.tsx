// 列表里的一条任务：记号、标题、多久前动过。第二行只在有话要说时才有（在等你什么、名下几个人在干什么）。
import { Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { TaskListItem } from "@navi/shared";
import { statusCounts } from "@navi/shared/team";
import { StatusMark, wordColor } from "@/components/StatusMark";
import { statusLine, type StatusWord } from "@/lib/statusLine";
import { agoText } from "@/lib/time";
import { fonts, useTheme } from "@/lib/theme";

export function TaskListRow({
  task,
  workers,
  expanded,
  onToggle,
  onPress,
  onWorkerPress,
}: {
  task: TaskListItem;
  workers: TaskListItem[];
  expanded: boolean;
  onToggle: () => void;
  onPress: () => void;
  onWorkerPress: (worker: TaskListItem) => void;
}) {
  if (task.mode !== "team") return <Row task={task} onPress={onPress} />;
  return (
    <View>
      <Row task={task} workers={workers} expanded={expanded} onToggle={workers.length ? onToggle : undefined} onPress={onPress} />
      {expanded
        ? workers.map((worker) => (
            <Row key={worker.id} task={worker} parentTitle={task.title || "团队调度台"} onPress={() => onWorkerPress(worker)} />
          ))
        : null}
    </View>
  );
}

function Row({
  task,
  workers = [],
  parentTitle,
  expanded,
  onToggle,
  onPress,
}: {
  task: TaskListItem;
  workers?: TaskListItem[];
  /** 非空 = 团队里的执行者，缩一级。 */
  parentTitle?: string;
  expanded?: boolean;
  onToggle?: () => void;
  onPress: () => void;
}) {
  const theme = useTheme();
  const nested = parentTitle !== undefined;
  const { indicator, brief } = statusLine(task, workers);
  const title = task.title || "无标题";
  const team = task.mode === "team";
  const plain = (text: string): StatusWord => ({ text, tone: null });
  const second = [
    ...brief,
    ...(team ? statusCounts(workers).map((bucket) => plain(`${bucket.n} ${bucket.label}`)) : []),
    ...(task.mode === "duet" ? [plain("讨论")] : []),
  ];
  return (
    <View style={{ flexDirection: "row", alignItems: "stretch" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={team ? `打开团队任务：${title}` : `打开任务：${title}${nested ? `，所属团队：${parentTitle}` : ""}`}
        onPress={onPress}
        style={({ pressed }) => ({
          flex: 1,
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 12,
          paddingLeft: nested ? 36 : 16,
          paddingRight: onToggle ? 0 : 16,
          paddingVertical: nested ? 9 : 12,
          backgroundColor: pressed ? theme.raised : "transparent",
        })}
      >
        <View style={{ height: 22, justifyContent: "center" }}>
          <StatusMark indicator={indicator} />
        </View>
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={{ color: task.archived ? theme.muted : theme.ink, fontSize: nested ? 15 : 16, lineHeight: 22, fontFamily: fonts.bodyMed }} numberOfLines={2}>
            {title}
          </Text>
          {second.length ? <Words words={second} /> : null}
        </View>
        <Text style={{ color: theme.faint, fontSize: 12, lineHeight: 22, fontFamily: fonts.body }}>{agoText(task.updatedAt)}</Text>
      </Pressable>
      {onToggle ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${expanded ? "收起" : "展开"}团队执行者：${title}`}
          accessibilityState={{ expanded }}
          onPress={onToggle}
          style={{ width: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Ionicons name={expanded ? "chevron-up" : "chevron-down"} size={16} color={theme.faint} />
        </Pressable>
      ) : null}
    </View>
  );
}

/** 几个状态词排成一行，中间点隔开。 */
export function Words({ words }: { words: StatusWord[] }) {
  const theme = useTheme();
  return (
    <Text style={{ color: theme.faint, fontSize: 13, lineHeight: 19, fontFamily: fonts.body }} numberOfLines={2}>
      {words.map((word, index) => (
        <Text key={word.text}>
          {index ? " · " : ""}
          <Text style={{ color: wordColor(word, theme) }}>{word.text}</Text>
        </Text>
      ))}
    </Text>
  );
}
