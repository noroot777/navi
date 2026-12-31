import { useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { refreshAll } from "@/lib/data";
import { useStore } from "@/lib/store";
import { fonts, useTheme } from "@/lib/theme";
import { Button, LinkButton } from "@/components/ui";

/** 这个连接还一轮都没拉成：等着；拉不成就说原因。照样每 5 秒再试一次，通了自己变成列表。 */
export function LinkWait() {
  const theme = useTheme();
  const router = useRouter();
  const problem = useStore((s) => s.linkProblem);
  const [trying, setTrying] = useState(false);
  const retry = () => {
    setTrying(true);
    refreshAll().catch(() => {}).finally(() => setTrying(false));
  };
  const reconnect = () => router.push("/connect");
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32, gap: 20 }}>
      {problem ? (
        <>
          <Text accessibilityRole="alert" style={{ color: theme.muted, fontSize: 15, lineHeight: 23, textAlign: "center", fontFamily: fonts.body }}>
            {problem.text}
          </Text>
          <View style={{ alignSelf: "stretch", gap: 4 }}>
            {problem.revoked ? (
              <Button label="重新连接" onPress={reconnect} />
            ) : (
              <>
                <Button label={trying ? "重试中…" : "重试"} onPress={retry} disabled={trying} />
                <LinkButton label="换个地址" onPress={reconnect} />
              </>
            )}
          </View>
        </>
      ) : (
        <ActivityIndicator color={theme.muted} />
      )}
    </View>
  );
}
