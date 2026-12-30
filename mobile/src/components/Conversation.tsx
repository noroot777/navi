// Renders a task's streamed output as a conversation, the way web/src/TaskDetail
// does: consecutive streamed text from the same run is merged into one markdown
// bubble; thinking / tool / error / done / user / system get their own
// treatment. Input is the flat LogLine[] accumulated from agent.events.
//
// Time: the .md carries no per-line timestamp for agent prose (shared ConvSeg's
// agent segment has no `at`), so per-turn 开始时刻·用时 is reconstructed from the
// surrounding 你→/〔系统〕 markers (their `at`) + the Session's startedAt/endedAt.
// Every agent bubble carries ITS OWN time — a resumed session prints one 用时 per
// turn, never repeating the whole-session span. Mirrors web's buildConversation.
import { Fragment, useRef, useState, type ReactNode } from "react";
import { View, Text, Pressable } from "react-native";
import type { Session } from "@navi/shared";
import { mergeFeed } from "@navi/shared/team";
import { annotationBatchDisplayText } from "@navi/shared/page-annotation-display";
import type { LogLine } from "@/lib/log";
import { useTheme, radius, fonts, type Theme } from "@/lib/theme";
import { formatInstant, Duration } from "@/lib/time";
import { SelectableText } from "./SelectableText";
import { MarkdownText } from "./MarkdownText";
import { SelectSheet } from "./SelectSheet";
import { SystemNotes, type SystemNote } from "./SystemNotes";

type Block =
  | { kind: "agentText"; text: string; agent?: string; sessionId?: string; endedAt?: string; key: string }
  | { kind: "thinking"; text: string; agent?: string; sessionId?: string; key: string }
  | { kind: "tool"; name: string; detail: string; agent?: string; sessionId?: string; key: string }
  | { kind: "error"; text: string; agent?: string; sessionId?: string; key: string }
  | { kind: "done"; text: string; at?: string; key: string }
  | { kind: "user"; text: string; at?: string; key: string }
  | { kind: "system"; text: string; at?: string; key: string; aside?: boolean };

type Timing = { time: string | null; endedAt: string | null };

export type ConversationInsertion = {
  key: string;
  at?: string | null;
  content: ReactNode;
};

// Flatten LogLines into render blocks, concatenating runs of streamed text.
function toBlocks(lines: LogLine[]): Block[] {
  const out: Block[] = [];
  let buf: { text: string; agent?: string; sessionId?: string; endedAt?: string; key: string } | null = null;
  // 任务时间线旁注先攒着，等这颗气泡收口再吐出来（见 LogLine.aside）：它砸在回合中间纯属
  // 偶然，原地渲染就把一条回复劈成两半，而它讲的其实是「这一回合跑着的时候顺带发生的事」。
  let asides: Block[] = [];
  const flush = () => {
    if (buf && buf.text.trim()) out.push({ kind: "agentText", ...buf });
    buf = null;
    if (asides.length) {
      out.push(...asides);
      asides = [];
    }
  };
  lines.forEach((l, i) => {
    const key = `${l.sessionId ?? "s"}-${i}`;
    if (l.kind === "text") {
      // Same run AND same agent merges; a different session starts a fresh bubble
      // (keeps each run's sessionId intact so its time tags the right bubble). The
      // turn's exec end (endedAt, set on the last seg) rides the merged bubble.
      if (buf && buf.agent === l.agent && buf.sessionId === l.sessionId) {
        buf.text += l.text;
        if (l.endedAt) buf.endedAt = l.endedAt;
      } else {
        flush();
        buf = { text: l.text, agent: l.agent, sessionId: l.sessionId, endedAt: l.endedAt, key };
      }
      return;
    }
    if (l.kind === "system" && l.aside) {
      const block: Block = { kind: "system", text: l.text, at: l.at, key, aside: true };
      if (buf) asides.push(block);
      else out.push(block);
      return;
    }
    flush();
    if (l.kind === "thinking") out.push({ kind: "thinking", text: l.text, agent: l.agent, sessionId: l.sessionId, key });
    else if (l.kind === "tool") out.push({ kind: "tool", name: l.name ?? "tool", detail: l.text, agent: l.agent, sessionId: l.sessionId, key });
    else if (l.kind === "error") out.push({ kind: "error", text: l.text, agent: l.agent, sessionId: l.sessionId, key });
    else if (l.kind === "done") out.push({ kind: "done", text: l.text, at: l.at, key });
    else if (l.kind === "user") out.push({ kind: "user", text: l.text, at: l.at, key });
    else if (l.kind === "system") out.push({ kind: "system", text: l.text, at: l.at, key });
  });
  flush();
  return out;
}

export function Conversation({
  lines,
  sessions = [],
  taskEndedAt,
  insertions = [],
}: {
  lines: LogLine[];
  sessions?: Session[];
  taskEndedAt?: string | null;
  insertions?: ConversationInsertion[];
}) {
  const theme = useTheme();
  const blocks = toBlocks(lines);
  const [selText, setSelText] = useState<string | null>(null);
  // Tail fallback for a run's LAST turn when nothing follows it in-stream: the
  // session's own endedAt, else the next run's start, else the task's endedAt.
  // Never "now", so finished historical views don't tick.
  const byStart = [...sessions].sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
  const runEnd = new Map<string, string | null>(
    byStart.map((s, i) => [s.id, s.endedAt ?? byStart[i + 1]?.startedAt ?? taskEndedAt ?? null]),
  );
  const startOf = new Map(sessions.map((s) => [s.id, s.startedAt] as const));

  // Per-turn timing. A resumed session shows as several agent bubbles; each must
  // carry ITS OWN 用时 (not the whole session's span). Two ordered passes:
  //   ① forward — time = session.startedAt for the run's FIRST agent bubble,
  //     else the preceding 你→/〔系统〕 marker's `at`.
  //   ② reverse — endedAt = the next 你→/〔系统〕 marker's `at` within the same
  //     run; a sessionId change resets the bracket so one run's clock never
  //     bleeds into the next. Falls back to runEnd for the tail bubble.
  // Mirrors web/src/TaskDetail.tsx buildConversation.
  const timings = new Map<string, Timing>();
  const seen = new Set<string>();
  let prevAt: string | null = null;
  for (const b of blocks) {
    // 旁注不开也不收一个回合，起止时刻一律不看它（和 web 的 isTurnInterjection 同一条）。
    if (b.kind === "system" && b.aside) continue;
    if (b.kind === "user" || b.kind === "system") {
      if (b.at) prevAt = b.at;
      continue;
    }
    if (b.kind !== "agentText") continue;
    const sid = b.sessionId;
    const firstOfRun = !sid || !seen.has(sid);
    if (sid) seen.add(sid);
    const sessStart = sid ? startOf.get(sid) ?? null : null;
    const time = firstOfRun ? sessStart : prevAt ?? sessStart;
    timings.set(b.key, { time, endedAt: null });
  }
  let nextAt: string | null = null;
  let rightRun: string | undefined;
  let rightRunSet = false;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === "system" && b.aside) continue;
    if (b.kind === "user" || b.kind === "system" || b.kind === "done") {
      const at = (b as { at?: string }).at;
      if (at) nextAt = at;
      continue;
    }
    if (b.kind !== "agentText") continue;
    if (!rightRunSet || b.sessionId !== rightRun) {
      nextAt = null;
      rightRun = b.sessionId;
      rightRunSet = true;
    }
    const t = timings.get(b.key);
    // Prefer the agentEnd marker (real exec end, idle excluded); fall back to the
    // wall-clock estimate (next marker / runEnd) for historical turns without it.
    if (t) t.endedAt = b.endedAt ?? nextAt ?? (b.sessionId ? runEnd.get(b.sessionId) ?? null : null);
  }

  // Feed boundaries attach a turn's start to its first visual block and its end
  // to its last one. This prevents a dispatch card from landing between an agent
  // bubble and a tool/thinking row that belongs to the same turn.
  const feedBounds = conversationFeedBounds(blocks, timings);
  const rows = mergeFeed(blocks, insertions, {
    itemStartTime: (block) => feedBounds.get(block.key)?.time,
    itemEndTime: (block) => feedBounds.get(block.key)?.endedAt,
    batchTime: (insertion) => insertion.at,
    itemKey: (block) => block.key,
    batchKey: (insertion) => insertion.key,
  });

  return (
    <>
      <View style={{ gap: 18 }}>
        {foldNotes(rows).map((entry) => (
          <Fragment key={entry.key}>
            {entry.kind === "notes"
              ? <SystemNotes notes={entry.notes} />
              : entry.row.kind === "batch"
                ? entry.row.batch.content
                : renderBlock(
                    entry.row.item,
                    theme,
                    entry.row.item.kind === "agentText" ? timings.get(entry.row.item.key) : undefined,
                    setSelText,
                  )}
          </Fragment>
        ))}
      </View>
      {selText != null && <SelectSheet text={selText} onClose={() => setSelText(null)} />}
    </>
  );
}

type FeedRow = ReturnType<typeof mergeFeed<Block, ConversationInsertion>>[number];
type FeedEntry = { kind: "row"; key: string; row: FeedRow } | { kind: "notes"; key: string; notes: SystemNote[] };

/** 挨在一起的几条系统的话并成一处，不让它们把会话挤开。 */
function foldNotes(rows: readonly FeedRow[]): FeedEntry[] {
  const out: FeedEntry[] = [];
  for (const row of rows) {
    if (row.kind !== "batch" && (row.item.kind === "system" || row.item.kind === "done")) {
      const note = { text: row.item.text, at: row.item.at };
      const last = out.at(-1);
      if (last?.kind === "notes") last.notes.push(note);
      else out.push({ kind: "notes", key: row.key, notes: [note] });
    } else out.push({ kind: "row", key: row.key, row });
  }
  return out;
}

function conversationFeedBounds(blocks: Block[], timings: Map<string, Timing>): Map<string, Timing> {
  const bounds = new Map<string, Timing>();
  let index = 0;
  while (index < blocks.length) {
    const block = blocks[index]!;
    if (block.kind === "user" || block.kind === "system" || block.kind === "done") {
      const at = block.at ?? null;
      bounds.set(block.key, { time: at, endedAt: at });
      index += 1;
      continue;
    }

    const groupKey = block.sessionId ? `session:${block.sessionId}` : `agent:${block.agent ?? ""}`;
    let end = index + 1;
    while (end < blocks.length) {
      const next = blocks[end]!;
      if (next.kind === "user" || next.kind === "system" || next.kind === "done") break;
      const nextGroupKey = next.sessionId ? `session:${next.sessionId}` : `agent:${next.agent ?? ""}`;
      if (nextGroupKey !== groupKey) break;
      end += 1;
    }

    const groupTimings = blocks
      .slice(index, end)
      .flatMap((item) => item.kind === "agentText" ? [timings.get(item.key)] : [])
      .filter((timing): timing is Timing => !!timing);
    const time = groupTimings[0]?.time ?? null;
    const endedAt = groupTimings.reduce<string | null>(
      (latest, timing) => timing.endedAt ?? timing.time ?? latest,
      null,
    );
    const first = blocks[index]!;
    const last = blocks[end - 1]!;
    bounds.set(first.key, { time, endedAt: first.key === last.key ? endedAt : null });
    if (first.key !== last.key) bounds.set(last.key, { time: null, endedAt });
    index = end;
  }
  return bounds;
}

const noteBox = (theme: Theme) => ({ borderLeftWidth: 2, borderLeftColor: theme.line2, paddingLeft: 12 });

// One agent turn: renders markdown straight on the page, no card (non-selectable — iOS UILabel gives no
// drag handles anyway), and a double-tap OR long-press opens the raw text in a
// full-screen SelectSheet whose UITextView-backed TextInput DOES give handles.
// Pretty in the thread, freely selectable on demand. Mirrors the WeChat pattern.
function AgentBubble({
  b,
  theme,
  timing,
  onSelect,
}: {
  b: Extract<Block, { kind: "agentText" }>;
  theme: Theme;
  timing?: Timing;
  onSelect?: (t: string) => void;
}) {
  const lastTap = useRef(0);
  const metaText = { color: theme.faint, fontSize: 12, fontFamily: fonts.body } as const;
  const onTap = () => {
    const n = Date.now();
    if (n - lastTap.current < 300) onSelect?.(b.text);
    lastTap.current = n;
  };
  return (
    <View>
      {b.agent || timing?.time ? (
        <View style={{ flexDirection: "row", marginBottom: 4 }}>
          <Text style={metaText}>{[b.agent, timing?.time ? formatInstant(timing.time) : null].filter(Boolean).join(" · ")}</Text>
          {timing?.time ? (
            <>
              <Text style={metaText}> · </Text>
              <Duration from={timing.time} to={timing.endedAt} style={metaText} />
            </>
          ) : null}
        </View>
      ) : null}
      <Pressable accessible={false} onPress={onTap} onLongPress={() => onSelect?.(b.text)} delayLongPress={350}>
        <MarkdownText value={b.text} selectable={false} style={{ color: theme.ink, fontSize: 16, lineHeight: 25 }} />
      </Pressable>
    </View>
  );
}

function renderBlock(b: Block, theme: Theme, timing?: Timing, onSelect?: (t: string) => void) {
  const metaText = { color: theme.faint, fontSize: 12, fontFamily: fonts.body } as const;
  switch (b.kind) {
    case "agentText":
      return <AgentBubble b={b} theme={theme} timing={timing} onSelect={onSelect} />;
    case "thinking":
      return (
        <View style={noteBox(theme)}>
          <SelectableText value={b.text} style={{ color: theme.muted, fontSize: 14, lineHeight: 21 }} />
        </View>
      );
    case "tool":
      return (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            alignSelf: "flex-start",
            maxWidth: "100%",
          }}
        >
          <Text style={{ flexShrink: 1, color: theme.muted, fontSize: 12, fontFamily: fonts.code }}>
            {b.name}
          </Text>
          {b.detail ? (
            <Text style={{ flexShrink: 1, color: theme.faint, fontSize: 12 }} numberOfLines={1}>
              {b.detail}
            </Text>
          ) : null}
        </View>
      );
    case "error":
      return (
        <View style={[noteBox(theme), { borderLeftColor: theme.danger }]}>
          <SelectableText value={b.text} style={{ color: theme.danger, fontSize: 14, lineHeight: 21 }} />
        </View>
      );
    case "done":
      return <SystemNotes notes={[{ text: b.text, at: b.at }]} />;
    case "user": {
      const displayText = annotationBatchDisplayText(b.text) ?? b.text;
      return (
        <View style={{ alignSelf: "flex-end", maxWidth: "88%", alignItems: "flex-end", gap: 4 }}>
          <View style={{ backgroundColor: theme.raised, paddingHorizontal: 14, paddingVertical: 10, borderRadius: radius.lg }}>
            <SelectableText value={displayText} style={{ color: theme.ink, fontSize: 16, lineHeight: 24 }} />
          </View>
          {b.at ? <Text style={metaText}>{formatInstant(b.at)}</Text> : null}
        </View>
      );
    }
    case "system":
      return <SystemNotes notes={[{ text: b.text, at: b.at }]} />;
  }
}
