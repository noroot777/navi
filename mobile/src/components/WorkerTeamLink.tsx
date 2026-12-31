import { Pressable, Text } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { fonts, useTheme } from "@/lib/theme";

export function WorkerTeamLink({ title, onPress }: { title: string; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`打开所属团队：${title}`}
      onPress={onPress}
      hitSlop={8}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 6, opacity: pressed ? 0.5 : 1 })}
    >
      <Ionicons name="people-outline" size={14} color={theme.muted} />
      <Text style={{ flexShrink: 1, color: theme.muted, fontSize: 13, fontFamily: fonts.bodyMed }} numberOfLines={1}>{title}</Text>
      <Ionicons name="chevron-forward" size={13} color={theme.faint} />
    </Pressable>
  );
}
