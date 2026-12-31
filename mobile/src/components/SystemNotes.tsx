import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { formatInstant } from "@/lib/time";
import { fonts, useTheme } from "@/lib/theme";

export interface SystemNote {
  text: string;
  at?: string;
}

/** 会话里系统说的话：一行小灰字。连着好几条时只露最新一条，点开看全部。 */
export function SystemNotes({ notes }: { notes: SystemNote[] }) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const last = notes.at(-1)!;
  const style = { color: theme.faint, fontSize: 12, lineHeight: 18, fontFamily: fonts.body } as const;
  const line = (note: SystemNote) => (note.at ? `${note.text} · ${formatInstant(note.at)}` : note.text);
  if (open) {
    return (
      <Pressable accessibilityRole="button" accessibilityLabel="收起系统记录" onPress={() => setOpen(false)}>
        <View style={{ gap: 6 }}>
          {notes.map((note, index) => <Text key={index} style={style}>{line(note)}</Text>)}
        </View>
      </Pressable>
    );
  }
  const long = notes.length > 1 || last.text.length > 60;
  const body = <Text numberOfLines={2} style={style}>{line(last)}{notes.length > 1 ? ` · 还有 ${notes.length - 1} 条` : ""}</Text>;
  if (!long) return body;
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: false }} onPress={() => setOpen(true)} hitSlop={6}>
      {body}
    </Pressable>
  );
}
