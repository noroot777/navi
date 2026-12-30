// 手机自己的设置：连着哪一台、换掉或断开，和这个 app 的版本。电脑上那些设置不在这里改。
import { useState } from "react";
import { Alert, Linking, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { useRouter } from "expo-router";
import Constants from "expo-constants";
import { Ionicons } from "@expo/vector-icons";
import { hostLabel } from "@/lib/address";
import { getBaseURL, getConnection } from "@/lib/config";
import { disconnect } from "@/lib/data";
import { PRIVACY_URL } from "@/lib/links";
import { fonts, radius, useTheme } from "@/lib/theme";

export default function Settings() {
  const router = useRouter();
  const theme = useTheme();
  const [leaving, setLeaving] = useState(false);
  const url = getBaseURL();

  const leave = async () => {
    setLeaving(true);
    await disconnect();
    router.dismissTo("/");
  };
  const confirmLeave = () => {
    const message = "这台手机上存的地址和凭证会删掉，电脑上的任务不受影响。";
    // 网页导出版没有原生确认框（react-native-web 的 Alert 什么也不做）。
    if (Platform.OS === "web") {
      if (window.confirm(message)) void leave();
      return;
    }
    Alert.alert("断开连接？", message, [
      { text: "取消", style: "cancel" },
      { text: "断开", style: "destructive", onPress: () => void leave() },
    ]);
  };

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.bg }} contentContainerStyle={{ padding: 16, gap: 20 }}>
      <Section>
        {url ? <Row label={getConnection() === "hub" ? "Hub" : "电脑"} value={hostLabel(url)} /> : null}
        <Row label={url ? "更换连接" : "连接到 Navi"} onPress={() => router.push("/connect")} />
        {url ? <Row label={leaving ? "正在断开…" : "断开连接"} danger onPress={leaving ? undefined : confirmLeave} /> : null}
      </Section>
      <Section>
        <Row label="隐私说明" onPress={() => void Linking.openURL(PRIVACY_URL)} />
        <Row label="版本" value={Constants.expoConfig?.version ?? ""} />
      </Section>
    </ScrollView>
  );
}

function Section({ children }: { children: React.ReactNode }) {
  const theme = useTheme();
  return <View style={{ borderRadius: radius.lg, backgroundColor: theme.panel, overflow: "hidden" }}>{children}</View>;
}

function Row({ label, value, danger, onPress }: { label: string; value?: string; danger?: boolean; onPress?: () => void }) {
  const theme = useTheme();
  const body = (
    <>
      <Text style={{ color: danger ? theme.danger : theme.ink, fontSize: 16, fontFamily: fonts.body }}>{label}</Text>
      <Text numberOfLines={1} style={{ flex: 1, textAlign: "right", color: theme.muted, fontSize: 15, fontFamily: fonts.body }}>{value}</Text>
      {onPress && !danger ? <Ionicons name="chevron-forward" size={16} color={theme.faint} /> : null}
    </>
  );
  const row = { minHeight: 50, flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16 } as const;
  return onPress ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [row, { backgroundColor: pressed ? theme.raised : "transparent" }]}
    >
      {body}
    </Pressable>
  ) : (
    <View style={row}>{body}</View>
  );
}
