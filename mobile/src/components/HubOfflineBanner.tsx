// 经 Hub 时本机不在线：列表和任务页顶上说一句（docs/hub.md 第 8 节），连回来后下一轮拉取成功就自己消失，不弹窗。
import { Text, View, type StyleProp, type ViewStyle } from "react-native";
import { hubOfflineText } from "@/lib/connection";
import { useStore } from "@/lib/store";
import { useTheme } from "@/lib/theme";

export function HubOfflineBanner({ style }: { style?: StyleProp<ViewStyle> }) {
  const theme = useTheme();
  const offline = useStore((s) => s.hubOffline);
  if (!offline) return null;
  return (
    <View
      accessibilityRole="alert"
      style={[{ backgroundColor: theme.raised, borderBottomWidth: 1, borderBottomColor: theme.line, paddingHorizontal: 16, paddingVertical: 10 }, style]}
    >
      <Text style={{ color: theme.ink, fontSize: 13, lineHeight: 19 }}>{hubOfflineText(offline)}</Text>
    </View>
  );
}
