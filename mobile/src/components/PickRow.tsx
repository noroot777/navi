import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { fonts, radius, useTheme } from "@/lib/theme";

/** 几行设置叠成一块。 */
export function PickList({ children }: { children: ReactNode }) {
  const theme = useTheme();
  return <View style={{ borderRadius: radius.lg, backgroundColor: theme.panel, overflow: "hidden" }}>{children}</View>;
}

/** 左边是什么、右边现在是哪一个，点开去选。 */
export function PickRow({ label, value, onPress }: { label: string; value: string; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label}：${value}`}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 48,
        flexDirection: "row",
        alignItems: "center",
        gap: 14,
        paddingHorizontal: 14,
        backgroundColor: pressed ? theme.raised : "transparent",
      })}
    >
      <Text style={{ color: theme.ink, fontSize: 15, fontFamily: fonts.body }}>{label}</Text>
      <Text numberOfLines={1} style={{ flex: 1, textAlign: "right", color: theme.muted, fontSize: 15, fontFamily: fonts.body }}>{value}</Text>
      <Ionicons name="chevron-forward" size={15} color={theme.faint} />
    </Pressable>
  );
}
