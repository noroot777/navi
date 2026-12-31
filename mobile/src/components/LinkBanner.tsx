// 连不上时顶上那一句，列表和任务页共用。连回来后下一轮拉取成功就自己消失，不弹窗。
//   · 经 Hub、自己那台不在线（docs/hub.md 第 8 节）：名下有好几台时说清是哪一台，另有在线的就在底下能切过去；
//   · 地址连不上，或者这台手机的凭证被收回了。
import { Pressable, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { hubOfflineText } from "@/lib/connection";
import { currentMachine } from "@/lib/currentMachine";
import { switchMachine } from "@/lib/data";
import { machineLabel } from "@/lib/machines";
import { useStore } from "@/lib/store";
import { fonts, useTheme } from "@/lib/theme";

export function LinkBanner() {
  const router = useRouter();
  const offline = useStore((s) => s.hubOffline);
  const problem = useStore((s) => s.linkProblem);
  const name = useStore(() => currentMachine.spokenName());
  const machine = useStore((s) => s.machine);
  const machines = useStore((s) => s.machines) ?? [];
  if (offline) {
    const others = machine ? machines.filter((m) => m.online && m.id !== machine.id) : [];
    const only = others.length === 1 ? others[0]! : null;
    return (
      <Banner
        text={hubOfflineText(offline, undefined, name)}
        action={others.length ? (only ? `切到「${machineLabel(only, machines)}」` : "换一台电脑") : null}
        onAction={() => (only ? switchMachine(only) : router.push("/machines"))}
      />
    );
  }
  if (!problem) return null;
  return (
    <Banner text={problem.text} action={problem.revoked ? "重新连接" : null} onAction={() => router.push("/connect")} />
  );
}

export function Banner({ text, action, onAction }: { text: string; action?: string | null; onAction?: () => void }) {
  const theme = useTheme();
  return (
    <View style={{ backgroundColor: theme.raised, paddingHorizontal: 16, paddingVertical: 10, gap: 4 }}>
      <Text accessibilityRole="alert" style={{ color: theme.ink, fontSize: 13, lineHeight: 19, fontFamily: fonts.body }}>{text}</Text>
      {action ? (
        <Pressable accessibilityRole="button" onPress={onAction} hitSlop={8} style={{ alignSelf: "flex-start", paddingVertical: 4 }}>
          <Text style={{ color: theme.accent, fontSize: 13, lineHeight: 19, fontFamily: fonts.bodySemi }}>{action}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
