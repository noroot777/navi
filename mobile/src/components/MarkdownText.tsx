// Selectable Markdown renderer for native. Renders markdown styling (headings,
// bold, code, lists) with RN <Text>. iOS <Text> is UILabel-backed, so long-press
// only offers "Copy all" — there are NO drag handles to select a span. For free
// span selection, callers open the raw text in a SelectSheet (UITextView-backed
// TextInput) instead; pass `selectable={false}` on bubbles that do that, so the
// outer Pressable's long-press/double-tap isn't swallowed by Text's own gesture.
//
// Parsing lives in @/lib/markdown (pure, unit-tested); this file is the view only.
import { ScrollView, View, Text, Linking, type TextStyle } from "react-native";
import { useTheme, fonts, radius, type Theme } from "@/lib/theme";
import { columnWidths, parseBlocks, parseInline, type Span } from "@/lib/markdown";

function Inline({ spans, theme, codeSize }: { spans: Span[]; theme: Theme; codeSize: number }) {
  return (
    <>
      {spans.map((s, i) => (
        <Text
          key={i}
          onPress={s.href ? () => { Linking.openURL(s.href!).catch(() => {}); } : undefined}
          suppressHighlighting={s.href ? true : undefined}
          style={[
            s.bold ? { fontFamily: fonts.bodySemi } : null,
            s.italic ? { fontStyle: "italic" as const } : null,
            s.code ? { fontFamily: fonts.code, fontSize: codeSize, color: theme.accent } : null,
            s.href ? { color: theme.accent, textDecorationLine: "underline" as const } : null,
          ]}
        >
          {s.text}
        </Text>
      ))}
    </>
  );
}

/** 列宽先算好再按行画，各行才对得齐；比屏幕宽就横着滑。 */
function Table({ head, rows, base, size, theme, selectable }: {
  head: string[];
  rows: string[][];
  base: TextStyle;
  size: number;
  theme: Theme;
  selectable: boolean;
}) {
  const text = size - 1;
  const widths = columnWidths(head, rows).map((em) => Math.ceil(em * text) + 20);
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false}>
      <View>
        {[head, ...rows].map((row, i) => (
          <View key={i} style={{ flexDirection: "row", borderBottomWidth: 1, borderBottomColor: theme.line }}>
            {row.map((cell, col) => (
              <Text
                key={col}
                selectable={selectable}
                style={[
                  base,
                  { width: widths[col], paddingRight: 20, paddingVertical: 7, fontSize: text, lineHeight: text + 7 },
                  i === 0 ? { fontFamily: fonts.bodySemi } : null,
                ]}
              >
                <Inline spans={parseInline(cell)} theme={theme} codeSize={text - 1} />
              </Text>
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

export function MarkdownText({
  value,
  style,
  selectable = true,
}: {
  value: string;
  style?: TextStyle;
  selectable?: boolean;
}) {
  const theme = useTheme();
  const base: TextStyle = { color: theme.ink, fontSize: 14, lineHeight: 21, ...style };
  const size = (base.fontSize as number) ?? 14;
  const blocks = parseBlocks(value);
  return (
    <View style={{ gap: 10 }}>
      {blocks.map((b, i) => {
        if (b.kind === "table") {
          return <Table key={i} head={b.head} rows={b.rows} base={base} size={size} theme={theme} selectable={selectable} />;
        }
        if (b.kind === "heading") {
          const hs = b.level === 1 ? size + 4 : b.level === 2 ? size + 2 : size + 1;
          return (
            <Text key={i} selectable={selectable} style={[base, { fontSize: hs, lineHeight: hs + 6, fontFamily: fonts.bodySemi }]}>
              <Inline spans={parseInline(b.text)} theme={theme} codeSize={size - 1} />
            </Text>
          );
        }
        if (b.kind === "code") {
          return (
            <View
              key={i}
              style={{
                backgroundColor: theme.overlay,
                borderRadius: radius.sm,
                borderWidth: 1,
                borderColor: theme.line,
                paddingHorizontal: 10,
                paddingVertical: 8,
              }}
            >
              <Text selectable={selectable} style={[base, { fontFamily: fonts.code, fontSize: size - 1, lineHeight: 19 }]}>
                {b.text}
              </Text>
            </View>
          );
        }
        if (b.kind === "list") {
          return (
            <View key={i} style={{ gap: 3 }}>
              {b.items.map((it, j) => (
                <View key={j} style={{ flexDirection: "row", gap: 7 }}>
                  <Text style={[base, { color: theme.muted }]}>{b.ordered ? `${j + 1}.` : "•"}</Text>
                  <Text selectable={selectable} style={[base, { flex: 1 }]}>
                    <Inline spans={parseInline(it)} theme={theme} codeSize={size - 1} />
                  </Text>
                </View>
              ))}
            </View>
          );
        }
        if (b.kind === "quote") {
          return (
            <View key={i} style={{ borderLeftWidth: 2, borderLeftColor: theme.line, paddingLeft: 10 }}>
              <Text selectable={selectable} style={[base, { color: theme.muted }]}>
                <Inline spans={parseInline(b.text)} theme={theme} codeSize={size - 1} />
              </Text>
            </View>
          );
        }
        return (
          <Text key={i} selectable={selectable} style={base}>
            <Inline spans={parseInline(b.text)} theme={theme} codeSize={size - 1} />
          </Text>
        );
      })}
    </View>
  );
}
