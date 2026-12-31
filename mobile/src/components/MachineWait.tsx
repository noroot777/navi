import { ActivityIndicator, Text, View } from "react-native";
import { usePathname, useRouter } from "expo-router";
import { useStore } from "@/lib/store";
import { fonts, useTheme } from "@/lib/theme";
import { Button } from "@/components/ui";

/** 经 Hub、还没问到名下有哪几台电脑：等着；问不到就说原因、给个重新连接的口子。照样每 5 秒再问一次，通了自己往下走。 */
export function MachineWait() {
  const theme = useTheme();
  const router = useRouter();
  const pathname = usePathname();
  const problem = useStore((s) => s.machinesProblem);
  // 从某一页直接打开时底下没有列表页：连接页顶替这一页，返回时不回到这张等不来的页上。
  const reconnect = () => (pathname === "/" ? router.push("/connect") : router.replace("/connect"));
  return (
    <View style={{ flex: 1, backgroundColor: theme.bg, alignItems: "center", justifyContent: "center", gap: 14, padding: 24 }}>
      {problem ? (
        <>
          <Text accessibilityRole="alert" style={{ color: theme.muted, fontSize: 14, lineHeight: 21, textAlign: "center", fontFamily: fonts.body }}>
            {problem}
          </Text>
          <Button label="重新连接" variant="secondary" onPress={reconnect} />
        </>
      ) : (
        <ActivityIndicator color={theme.muted} />
      )}
    </View>
  );
}
