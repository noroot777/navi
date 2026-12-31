import { Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type {
  Group,
  TaskListItem,
} from "@navi/shared";
import {
  statusCounts,
  teamNeverStarted,
  workerHaltStats,
} from "@navi/shared/team";
import type { TeamCuaStatus } from "@/lib/api";
import { fonts, radius, useTheme } from "@/lib/theme";

export function TeamOverview({
  task,
  workers,
  pausedGroups,
  settled,
  stopped,
  action,
  cuaStatus,
  cuaChecking,
  onRun,
  onHalt,
  onResume,
  onKillCua,
}: {
  task: TaskListItem;
  workers: TaskListItem[];
  pausedGroups: Group[];
  settled: boolean;
  stopped: boolean;
  action: "run" | "halt" | "resume" | null;
  cuaStatus: TeamCuaStatus | null;
  cuaChecking: boolean;
  onRun: () => void;
  onHalt: () => void;
  onResume: () => void;
  onKillCua: () => void;
}) {
  const theme = useTheme();
  const hasPausedGroups = pausedGroups.length > 0;
  const counts = statusCounts(workers).map((bucket) => `${bucket.n} ${bucket.label}`);

  return (
    <View style={{ gap: 10 }}>
      <View style={{ gap: 3 }}>
        <Text accessibilityRole="header" style={{ color: theme.ink, fontSize: 18, lineHeight: 25, fontFamily: fonts.bodySemi }}>
          {task.title || "无标题"}
        </Text>
        <Text style={{ color: theme.faint, fontSize: 12, lineHeight: 17, fontFamily: fonts.body }}>
          {["团队", task.team?.leadExecutorLabel || task.executorLabel || task.team?.lead || task.agentType, ...counts].filter(Boolean).join(" · ")}
        </Text>
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        {!task.archived && hasPausedGroups ? (
          <ActionButton label={action === "resume" ? "恢复中…" : "恢复全组"} icon="play" disabled={!!action} onPress={onResume} />
        ) : null}
        {!task.archived && !stopped && !settled ? (
          <ActionButton label={action === "halt" ? "停止中…" : "停止全组"} icon="stop" danger disabled={action === "halt"} onPress={onHalt} />
        ) : null}
        {/* 同 web:只服务第一次开工。开过台之后(idle)插一句话就会接回同一会话。 */}
        {!task.archived && !task.question && !hasPausedGroups && teamNeverStarted(task.status) ? (
          <ActionButton label={action === "run" ? "启动中…" : "运行"} icon="play" disabled={!!action} onPress={onRun} />
        ) : null}
      </View>

      {stopped ? <HaltNotice workers={workers} pausedGroups={pausedGroups} /> : null}
      {cuaChecking ? (
        <Text style={{ color: theme.faint, fontSize: 11, fontFamily: fonts.body }}>正在检查 computer-use 残留…</Text>
      ) : null}
      {cuaStatus?.current.detected ? (
        <CuaNotice status={cuaStatus} onKill={onKillCua} />
      ) : null}
    </View>
  );
}

function ActionButton({
  label,
  icon,
  danger,
  disabled,
  onPress,
}: {
  label: string;
  icon: "play" | "stop";
  danger?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  const color = danger ? theme.danger : theme.ink;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: 38,
        paddingHorizontal: 11,
        borderRadius: radius.md,
        backgroundColor: theme.raised,
        opacity: disabled ? 0.45 : 1,
      }}
    >
      <Ionicons name={icon} size={13} color={color} />
      <Text style={{ color, fontSize: 12, fontFamily: fonts.bodySemi }}>{label}</Text>
    </Pressable>
  );
}

function HaltNotice({ workers, pausedGroups }: { workers: TaskListItem[]; pausedGroups: Group[] }) {
  const theme = useTheme();
  const stats = workerHaltStats(workers);
  const workerText =
    stats.interrupted > 0
      ? `${stats.interrupted} 个执行者被暂停打断`
      : stats.completed > 0
        ? `${stats.completed} 个执行者已完成，没有被打断`
        : workers.length > 0
          ? "没有执行者被暂停打断"
          : "还没有执行者";
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 8,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: theme.line,
        backgroundColor: theme.raised,
        padding: 10,
      }}
    >
      <Ionicons name="pause-circle" size={16} color={theme.muted} />
      <Text style={{ flex: 1, color: theme.muted, fontSize: 12, lineHeight: 18, fontFamily: fonts.body }}>
        {pausedGroups.length > 0
          ? `${pausedGroups.length} 个内部组已停止 · ${workerText}`
          : `会话记录显示已停止；当前没有 paused 内部组可恢复 · ${workerText}`}
      </Text>
    </View>
  );
}

function CuaNotice({ status, onKill }: { status: TeamCuaStatus; onKill: () => void }) {
  const theme = useTheme();
  const current = status.current;
  return (
    <View
      style={{
        gap: 8,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: `${theme.warn}66`,
        backgroundColor: `${theme.warn}12`,
        padding: 11,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <Ionicons name="warning" size={17} color={theme.warn} />
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={{ color: theme.ink, fontSize: 12, fontFamily: fonts.bodySemi }}>
            检测到 computer-use 服务仍在运行
          </Text>
          <Text style={{ color: theme.muted, fontSize: 11, lineHeight: 17, fontFamily: fonts.body }}>
            {current.sideEffect}
          </Text>
          {current.processes.length > 0 ? (
            <Text style={{ color: theme.faint, fontSize: 10, fontFamily: fonts.body }}>
              pid {current.processes.map((process) => process.pid).join(", ")}
            </Text>
          ) : null}
        </View>
      </View>
      <Pressable
        accessibilityRole="button"
        onPress={onKill}
        style={{
          alignSelf: "flex-end",
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          minHeight: 36,
          paddingHorizontal: 11,
          borderRadius: radius.md,
          borderWidth: 1,
          borderColor: `${theme.warn}88`,
        }}
      >
        <Ionicons name="trash-bin-outline" size={13} color={theme.warn} />
        <Text style={{ color: theme.warn, fontSize: 12, fontFamily: fonts.bodySemi }}>强制清理</Text>
      </Pressable>
    </View>
  );
}
