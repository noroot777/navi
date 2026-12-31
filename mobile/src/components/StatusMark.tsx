import { useEffect, useRef } from "react";
import { Animated, View } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import { TASK_LOOK, type TaskMark, type TaskStatusIndicator } from "@navi/shared/task-look";
import type { StatusWord } from "@/lib/statusLine";
import { useTheme, type Theme } from "@/lib/theme";

const SIZE = 8;

/**
 * 任务前面那颗记号，画法同电脑上的侧栏（web/src/styles/task-status-dot.css）：琥珀 = 轮到你；主色 = 机器的事，
 * 在跑的会跳；红 = 出事了；做完没验收是蓝灰；还没轮到是灰环。没有记号时位置留着，标题照样对齐。
 */
export function StatusMark({ indicator }: { indicator: TaskStatusIndicator | null }) {
  const theme = useTheme();
  const mark = indicator ? TASK_LOOK[indicator].mark : null;
  if (mark === "run") return <Pulse color={theme.run} />;
  return <View style={[{ width: SIZE, height: SIZE, borderRadius: SIZE / 2 }, mark ? paint(mark, theme) : null]} />;
}

function paint(mark: Exclude<TaskMark, "run">, theme: Theme) {
  switch (mark) {
    case "queue": return { borderWidth: 1.5, borderColor: theme.faint };
    case "stalled": return { borderWidth: 1.5, borderColor: theme.danger, backgroundColor: `${theme.danger}29` };
    case "wait": return { backgroundColor: theme.warn };
    case "hold": return { backgroundColor: theme.run };
    case "open": return { backgroundColor: theme.unaccepted };
    case "new": return { backgroundColor: theme.ok };
    case "bad": return { backgroundColor: theme.danger };
  }
}

function Pulse({ color }: { color: string }) {
  const still = useReducedMotion();
  const pulse = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (still) return;
    const beat = (toValue: number) => Animated.timing(pulse, { toValue, duration: 675, useNativeDriver: true });
    const loop = Animated.loop(Animated.sequence([beat(0), beat(1)]));
    loop.start();
    return () => loop.stop();
  }, [pulse, still]);
  return (
    <Animated.View
      style={{
        width: SIZE,
        height: SIZE,
        borderRadius: SIZE / 2,
        backgroundColor: color,
        opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.35, 1] }),
        transform: [{ scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.8, 1] }) }],
      }}
    />
  );
}

export const wordColor = (word: StatusWord, theme: Theme): string =>
  word.tone === "ask" ? theme.warn : word.tone === "bad" ? theme.danger : theme.muted;
