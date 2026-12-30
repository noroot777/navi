import { Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { TaskListItem } from "@navi/shared";
import type { Batch } from "@navi/shared/team";
import { formatInstant } from "@/lib/time";
import { fonts, radius, useTheme } from "@/lib/theme";
import { StatusMark, wordColor } from "@/components/StatusMark";
import { statusLine, type StatusWord } from "@/lib/statusLine";

export function TeamWorkerBatchCard({
  batch,
  batchNumber,
  workerNumber,
  onOpenWorker,
}: {
  batch: Batch;
  batchNumber: number;
  workerNumber: ReadonlyMap<string, number>;
  onOpenWorker: (id: string) => void;
}) {
  const theme = useTheme();

  return (
    <View
      style={{
        overflow: "hidden",
        borderRadius: radius.lg,
        backgroundColor: theme.panel,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 14, paddingVertical: 10 }}>
        <Text style={{ flex: 1, color: theme.muted, fontSize: 13, fontFamily: fonts.bodyMed }}>
          {[`批次 ${batchNumber}`, batch.serial ? "串行" : "并行", batch.group?.paused ? "已停止" : null].filter(Boolean).join(" · ")}
        </Text>
        <Text style={{ color: theme.faint, fontSize: 12, fontFamily: fonts.body }}>{formatInstant(batch.at)}</Text>
      </View>

      {batch.workers.map((worker) => (
        <WorkerRow
          key={worker.id}
          worker={worker}
          number={workerNumber.get(worker.id) ?? 0}
          groupPaused={!!batch.group?.paused}
          onPress={() => onOpenWorker(worker.id)}
        />
      ))}
    </View>
  );
}

function WorkerRow({
  worker,
  number,
  groupPaused,
  onPress,
}: {
  worker: TaskListItem;
  number: number;
  groupPaused: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  const { indicator, words } = statusLine(worker);
  const word = heldBack(worker, groupPaused) ?? words[0]!;
  const executor = worker.executorLabel?.trim() || worker.agentType;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`打开执行者 ${number}：${worker.title}`}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 11,
        paddingHorizontal: 14,
        paddingVertical: 11,
        borderTopWidth: 1,
        borderTopColor: theme.line,
        backgroundColor: pressed ? theme.raised : "transparent",
      })}
    >
      <StatusMark indicator={indicator} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text numberOfLines={2} style={{ color: theme.ink, fontSize: 15, lineHeight: 21, fontFamily: fonts.bodyMed }}>
          {worker.title}
        </Text>
        <Text numberOfLines={1} style={{ color: theme.faint, fontSize: 12, lineHeight: 17, fontFamily: fonts.body }}>
          <Text style={{ color: wordColor(word, theme) }}>{word.text}</Text>
          {executor ? ` · ${executor}` : ""}
        </Text>
      </View>
      <Ionicons name="chevron-forward" size={15} color={theme.faint} />
    </Pressable>
  );
}

/** 不是它自己停下的：全组被停了，或者还排在前面几位后头。 */
function heldBack(worker: TaskListItem, groupPaused: boolean): StatusWord | null {
  if (worker.question || worker.stage === "verify_failed") return null;
  if (groupPaused && worker.status === "paused") return { text: "被停止全组打断", tone: null };
  if (groupPaused && (worker.status === "queued" || worker.status === "backlog")) return { text: "所属组已停止", tone: null };
  if (worker.status === "queued" && worker.queuePosition != null) return { text: `排队第 ${worker.queuePosition + 1} 位`, tone: null };
  return null;
}
