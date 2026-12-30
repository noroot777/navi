import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { MarkdownText } from "@/components/MarkdownText";
import { fonts, radius, useTheme } from "@/lib/theme";

// 收着时露多少：够认出是哪件事，不把会话挤出屏幕。
const PEEK = 132;
const LONG = 220;

/** 任务的正文（当初写下的需求）。长的先收着。 */
export function TaskBrief({ value }: { value: string }) {
  const theme = useTheme();
  const long = value.length > LONG || value.split("\n").length > 6;
  const [open, setOpen] = useState(false);
  return (
    <View style={{ backgroundColor: theme.raised, borderRadius: radius.lg, paddingHorizontal: 14, paddingVertical: 12, gap: 8 }}>
      <View style={long && !open ? { maxHeight: PEEK, overflow: "hidden" } : null}>
        <MarkdownText value={value} style={{ color: theme.ink, fontSize: 15, lineHeight: 23 }} />
      </View>
      {long ? (
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen((now) => !now)} hitSlop={10} style={{ alignSelf: "flex-start" }}>
          <Text style={{ color: theme.muted, fontSize: 13, fontFamily: fonts.bodyMed }}>{open ? "收起" : "展开全文"}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
