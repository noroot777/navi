// 经 Hub 时本机不在线：列表和任务页顶上说一句（docs/hub.md 第 8 节），连回来后下一轮拉取成功就自己消失，不弹窗。
// 名下有好几台时说清是哪一台；另有在线的，就在这一句底下能切过去。
import { Pressable, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { useRouter } from "expo-router";
import { hubOfflineText } from "@/lib/connection";
import { currentMachine } from "@/lib/currentMachine";
import { switchMachine } from "@/lib/data";
import { machineLabel } from "@/lib/machines";
import { useStore } from "@/lib/store";
import { fonts, useTheme } from "@/lib/theme";

export function HubOfflineBanner({ style }: { style?: StyleProp<ViewStyle> }) {
  const theme = useTheme();
  const router = useRouter();
  const offline = useStore((s) => s.hubOffline);
  const name = useStore(() => currentMachine.spokenName());
  const machine = useStore((s) => s.machine);
  const machines = useStore((s) => s.machines) ?? [];
  if (!offline) return null;
  const others = machine ? machines.filter((m) => m.online && m.id !== machine.id) : [];
  const only = others.length === 1 ? others[0]! : null;
  return (
    <View
      style={[{ backgroundColor: theme.raised, borderBottomWidth: 1, borderBottomColor: theme.line, paddingHorizontal: 16, paddingVertical: 10, gap: 4 }, style]}
    >
      <Text accessibilityRole="alert" style={{ color: theme.ink, fontSize: 13, lineHeight: 19 }}>{hubOfflineText(offline, undefined, name)}</Text>
      {others.length ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => (only ? switchMachine(only) : router.push("/machines"))}
          hitSlop={8}
          style={{ alignSelf: "flex-start", paddingVertical: 4 }}
        >
          <Text style={{ color: theme.accent, fontSize: 13, lineHeight: 19, fontFamily: fonts.bodySemi }}>
            {only ? `切到「${machineLabel(only, machines)}」` : "换一台电脑"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
