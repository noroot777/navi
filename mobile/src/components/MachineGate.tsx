// 经 Hub、还不知道看哪一台电脑时，列表页换成这一屏：头一次连上有好几台要选，或者刚才那台被解绑了。
// 名单跟着列表那一轮定时拉取刷新，选中之前别的请求都不发（machineSession.ts）。
import { ActivityIndicator, Pressable, ScrollView, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { HOW_TO_BIND } from "@/lib/connection";
import { switchMachine } from "@/lib/data";
import { useStore } from "@/lib/store";
import { fonts, useTheme } from "@/lib/theme";
import { MachineList } from "@/components/MachineList";

export function MachineGate() {
  const theme = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const gone = useStore((s) => s.choosing);
  const machines = useStore((s) => s.machines);
  const none = machines?.length === 0;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.bg }}
      contentContainerStyle={{ paddingTop: insets.top + 6, paddingBottom: insets.bottom + 20, gap: 14 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 16 }}>
        <Text style={{ flex: 1, color: theme.ink, fontSize: 26, fontFamily: fonts.bodySemi }}>
          {none ? "还没有电脑" : "选一台电脑"}
        </Text>
        <Pressable accessibilityRole="button" accessibilityLabel="打开设置" onPress={() => router.push("/settings")} hitSlop={12}>
          <Ionicons name="settings-outline" size={22} color={theme.muted} />
        </Pressable>
      </View>
      {gone || none ? (
        <Text accessibilityRole="alert" style={{ color: theme.muted, fontSize: 14, lineHeight: 21, paddingHorizontal: 16, fontFamily: fonts.body }}>
          {[gone ? `「${gone}」已经从你的账号解绑。` : null, none ? HOW_TO_BIND : null].filter(Boolean).join("")}
        </Text>
      ) : null}
      {machines ? (
        <View style={{ paddingHorizontal: 8 }}>
          <MachineList onPick={switchMachine} />
        </View>
      ) : (
        <ActivityIndicator color={theme.muted} />
      )}
    </ScrollView>
  );
}
