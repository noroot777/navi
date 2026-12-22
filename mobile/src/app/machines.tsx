// 换一台电脑看。从列表页顶上当前这台的名字、或者「不在线」那一句进来。
import { ScrollView } from "react-native";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { switchMachine } from "@/lib/data";
import type { MachineRef } from "@/lib/machines";
import { useStore } from "@/lib/store";
import { useTheme } from "@/lib/theme";
import { MachineList } from "@/components/MachineList";

export default function Machines() {
  const theme = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const current = useStore((s) => s.machine);
  const pick = (machine: MachineRef) => {
    // 真换了：退回列表由 _layout.tsx 一处做，这一页和底下的任务页一起收。
    if (machine.id !== current?.id) switchMachine(machine);
    else if (router.canGoBack()) router.back();
    else router.replace("/");
  };
  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.bg }} contentContainerStyle={{ padding: 8, paddingBottom: insets.bottom + 16 }}>
      <MachineList onPick={pick} />
    </ScrollView>
  );
}
