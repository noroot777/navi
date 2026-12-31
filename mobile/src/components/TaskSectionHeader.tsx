// 任务列表的分节头与「显示另外 N 条」。年龄闸的展开/收起在每一种分节上都长一个样，共用一个组件才不会改好一处漏一处。
import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { fonts, useTheme } from "@/lib/theme";

export function SectionHeader({ label, right }: { label: string; right?: ReactNode }) {
  const theme = useTheme();
  return (
    <View style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16, paddingTop: 10 }}>
      <Text style={{ flex: 1, color: theme.muted, fontSize: 13, fontFamily: fonts.bodySemi }} numberOfLines={1}>{label}</Text>
      {right}
    </View>
  );
}

/** 收着/展开一段的那一行：年龄闸的尾行、底下的「已归档」。 */
export function FoldRow({ label, expanded, accessibilityLabel, onToggle }: {
  label: string;
  expanded: boolean;
  accessibilityLabel?: string;
  onToggle: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ expanded }}
      onPress={onToggle}
      // 左边留出记号那一格，字和标题对齐。
      style={({ pressed }) => ({
        minHeight: 44,
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingLeft: 36,
        paddingRight: 16,
        backgroundColor: pressed ? theme.raised : "transparent",
      })}
    >
      <Text style={{ color: theme.muted, fontSize: 14, fontFamily: fonts.body }}>{label}</Text>
      <Ionicons name={expanded ? "chevron-up" : "chevron-down"} size={14} color={theme.faint} />
    </Pressable>
  );
}

/** 年龄闸的尾行。数字要说清「藏了几条」，否则只会觉得任务丢了。 */
export function PreviewMoreRow({ hiddenCount, expanded, onToggle }: { hiddenCount: number; expanded: boolean; onToggle: () => void }) {
  if (hiddenCount <= 0) return null;
  return <FoldRow label={expanded ? "收起超过一天没动的" : `另外 ${hiddenCount} 条超过一天没动`} expanded={expanded} onToggle={onToggle} />;
}
