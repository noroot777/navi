import { ActivityIndicator, Text, View } from "react-native";
import { usePathname, useRouter } from "expo-router";
import { useStore } from "@/lib/store";
import { fonts, useTheme } from "@/lib/theme";
import { Button } from "@/components/ui";

/** 经 Hub、还没问到名下有哪几台电脑：等着；问不到就说原因、给个去设置的口子。照样每 5 秒再问一次，通了自己往下走。 */
export function MachineWait() {
  const theme = useTheme();
  const router = useRouter();
  const pathname = usePathname();
  const problem = useStore((s) => s.machinesProblem);
  // 从某一页直接打开时底下没有列表页：设置页顶替这一页，存完回列表，不回到这张等不来的页上。
  const openSettings = () => (pathname === "/" ? router.push("/settings") : router.replace("/settings"));
  return (
    <View style={{ flex: 1, backgroundColor: theme.bg, alignItems: "center", justifyContent: "center", gap: 14, padding: 24 }}>
      {problem ? (
        <>
          <Text accessibilityRole="alert" style={{ color: theme.muted, fontSize: 14, lineHeight: 21, textAlign: "center", fontFamily: fonts.body }}>
            {problem}
          </Text>
          <Button label="去设置" variant="secondary" onPress={openSettings} />
        </>
      ) : (
        <ActivityIndicator color={theme.muted} />
      )}
    </View>
  );
}
