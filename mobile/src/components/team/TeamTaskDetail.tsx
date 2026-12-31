import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  Alert,
  KeyboardAvoidingView,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  type Group,
  type Session,
  type TaskListItem,
} from "@navi/shared";
import {
  batchesOf,
  isTeamSettled,
  teamGroupsOf,
  workersOf,
} from "@navi/shared/team";
import { alertFailure } from "@/lib/alertFailure";
import { api, type TeamCuaStatus } from "@/lib/api";
import { refreshAll } from "@/lib/data";
import {
  keyboardAvoidingBehavior,
  useAndroidKeyboardOverlap,
  useKeyboardOffset,
  useKeyboardVisible,
} from "@/lib/keyboard";
import type { StickyBottom } from "@/lib/scroll";
import type { LogLine } from "@/lib/log";
import { useStore } from "@/lib/store";
import { fonts, radius, useTheme } from "@/lib/theme";
import { useRead } from "@/lib/useRead";
import { Conversation, type ConversationInsertion } from "@/components/Conversation";
import { QuestionCard } from "@/components/QuestionCard";
import { TaskBrief } from "@/components/TaskBrief";
import { TaskNav } from "@/components/TaskNav";
import { TeamOverview } from "./TeamOverview";
import { TeamWorkerBatchCard } from "./TeamWorkerBatchCard";

const NO_GROUPS: Group[] = [];

export function TeamTaskDetail({
  task,
  body,
  lines,
  sessions,
  input,
  refreshing,
  scrollRef,
  sticky,
  onInputChange,
  onSend,
  onRefresh,
  onArchive,
  onUnarchive,
  onDelete,
}: {
  task: TaskListItem;
  // 正文由任务页按 id 单取后传进来（列表接口不带它）；undefined = 还没读到。
  body: string | undefined;
  lines: LogLine[];
  sessions: Session[];
  input: string;
  refreshing: boolean;
  scrollRef: RefObject<ScrollView | null>;
  /** 粘底与「把某块拉进视野」，与单飞详情共用一套（见 lib/scroll.ts）。 */
  sticky: StickyBottom;
  onInputChange: (text: string) => void;
  onSend: () => void | Promise<void>;
  onRefresh: () => void | Promise<void>;
  onArchive: () => void;
  onUnarchive: () => void;
  onDelete: () => void;
}) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const keyboardOffset = useKeyboardOffset();
  const theme = useTheme();
  const allTasks = useStore((state) => state.tasks);
  const allGroups = useStore((state) => state.groups);
  const { value: ownGroups, load: loadGroups, change: changeGroups } = useRead(useCallback(() => api.groupsByOwnerTask(task.id), [task.id]));
  const internalGroups = ownGroups ?? NO_GROUPS;
  const [action, setAction] = useState<"run" | "halt" | "resume" | null>(null);
  const halts = useRef(0);
  const { value: cua, busy: cuaChecking, load: loadCua, change: changeCua } = useRead(useCallback((): Promise<TeamCuaStatus | null> => api.teamCuaStatus(task.id), [task.id]));
  const cuaStatus = cua ?? null;

  const workers = useMemo(() => workersOf(allTasks, task.id), [allTasks, task.id]);
  const availableGroups = useMemo(() => {
    const byId = new Map(allGroups.map((group) => [group.id, group]));
    internalGroups.forEach((group) => byId.set(group.id, group));
    return [...byId.values()];
  }, [allGroups, internalGroups]);
  const teamGroups = useMemo(
    () => teamGroupsOf(availableGroups, task.id, workers),
    [availableGroups, task.id, workers],
  );
  const pausedGroups = useMemo(() => teamGroups.filter((group) => group.paused), [teamGroups]);
  const batches = useMemo(() => batchesOf(workers, teamGroups), [workers, teamGroups]);
  const workerNumber = useMemo(
    () => new Map(workers.map((worker, index) => [worker.id, index + 1])),
    [workers],
  );
  const openWorker = useCallback((workerId: string) => router.push(`/task/${workerId}`), [router]);
  // 调度者提的问题夹在概览和会话之间，点进它的输入框时键盘会盖住下半张卡。位置当场量，
  // 不缓存（和单飞详情同一套，见 lib/scroll.ts 的 revealNode）。
  const questionRef = useRef<View>(null);
  const revealQuestion = useCallback(() => sticky.revealNode(questionRef.current), [sticky]);
  const batchInsertions = useMemo<ConversationInsertion[]>(
    () => batches.map((batch, index) => ({
      key: batch.key,
      at: batch.at,
      content: (
        <TeamWorkerBatchCard
          batch={batch}
          batchNumber={index + 1}
          workerNumber={workerNumber}
          onOpenWorker={openWorker}
        />
      ),
    })),
    [batches, openWorker, workerNumber],
  );
  const settled = isTeamSettled(task.status === "running", workers);
  const haltedByHistory = useMemo(() => activeTeamHaltMarker(lines), [lines]);
  const stopped = pausedGroups.length > 0 || (teamGroups.length === 0 && haltedByHistory);

  const refreshInternalGroups = useCallback(async (showError = false) => {
    const error = await loadGroups();
    if (error && showError) alertFailure("刷新内部组失败", error);
  }, [loadGroups]);

  // Reuse the app-wide 5s task-list refresh as the cadence signal instead of
  // creating another timer. This keeps group.paused current when a halt/resume
  // was triggered from web or another phone, while conversation polling stays 3s.
  useEffect(() => {
    void refreshInternalGroups();
  }, [allTasks, refreshInternalGroups]);

  const refreshCuaStatus = useCallback(async (showError = false) => {
    const error = await loadCua();
    if (error && showError) alertFailure("检查失败", error);
  }, [loadCua]);

  // Only a genuinely paused internal group means the team was halted. A naturally
  // settled team has nothing to recover and does not trigger residual checks.
  useEffect(() => {
    if (stopped && !task.archived) void refreshCuaStatus();
    else changeCua(() => null);
  }, [changeCua, refreshCuaStatus, stopped, task.archived]);

  const runLead = async () => {
    setAction("run");
    try {
      await api.runTask(task.id);
      await refreshAll();
    } catch (error) {
      alertFailure("运行失败", error);
    } finally {
      setAction((now) => (now === "run" ? null : now));
    }
  };

  const haltTeam = () =>
    Alert.alert(
      "停止全组？",
      "调度台会被停掉并保留会话；正在运行或排队的执行者会随内部组暂停，之后可以恢复。",
      [
        { text: "取消", style: "cancel" },
        {
          text: "停止全组",
          style: "destructive",
          onPress: async () => {
            setAction("halt");
            halts.current += 1;
            try {
              const affected = new Set(teamGroups.map((group) => group.id));
              await api.teamHalt(task.id);
              changeGroups((held) =>
                held?.map((group) => affected.has(group.id) ? { ...group, paused: true } : group),
              );
              await Promise.all([refreshInternalGroups(true), refreshAll().catch(() => {})]);
              await refreshCuaStatus();
            } catch (error) {
              alertFailure("停止失败", error);
            } finally {
              setAction((now) => (now === "halt" ? null : now));
            }
          },
        },
      ],
    );

  const resumeTeam = async () => {
    if (pausedGroups.length === 0) return;
    setAction("resume");
    const mine = halts.current;
    try {
      await Promise.all(pausedGroups.map((group) => api.runGroup(group.id)));
      // 等的时候又按了停止：剩下的几步不做了。
      if (halts.current !== mine) return;
      const resumed = new Set(pausedGroups.map((group) => group.id));
      changeGroups((held) =>
        held?.map((group) => resumed.has(group.id) ? { ...group, paused: false } : group),
      );
      if (task.status !== "running") await api.runTask(task.id);
      changeCua(() => null);
      await Promise.all([refreshInternalGroups(true), refreshAll()]);
    } catch (error) {
      alertFailure("恢复失败", error);
    } finally {
      setAction((now) => (now === "resume" ? null : now));
    }
  };

  const confirmKillCua = () => {
    const current = cuaStatus?.current;
    if (!current?.detected) return;
    Alert.alert("强制清理 computer-use？", current.sideEffect, [
      { text: "取消", style: "cancel" },
      {
        text: "强制清理",
        style: "destructive",
        onPress: async () => {
          try {
            const result = await api.killTeamCua(task.id);
            changeCua(() => ({ taskId: task.id, current: result.status, last: current }));
            Alert.alert("清理结果", [result.status.message, result.warning].filter(Boolean).join("\n\n"));
          } catch (error) {
            alertFailure("清理失败", error);
          }
        },
      },
    ]);
  };

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: theme.bg }}
      behavior={keyboardAvoidingBehavior}
      keyboardVerticalOffset={keyboardOffset}
    >
      <TaskNav task={task} workers={workers} onArchive={onArchive} onUnarchive={onUnarchive} onDelete={onDelete} />

      {/* 量可视区用的一层，见 lib/scroll.ts。 */}
      <View ref={sticky.viewportRef} style={{ flex: 1 }}>
      <ScrollView
        ref={scrollRef}
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: 16, gap: 14, paddingBottom: 28 }}
        onScroll={sticky.onScroll}
        scrollEventThrottle={64}
        onContentSizeChange={sticky.onContentSizeChange}
        onLayout={sticky.onLayout}
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={theme.muted} />}
      >
        <TeamOverview
          task={task}
          workers={workers}
          pausedGroups={pausedGroups}
          settled={settled}
          stopped={stopped}
          action={action}
          cuaStatus={cuaStatus}
          cuaChecking={cuaChecking}
          onRun={() => void runLead()}
          onHalt={haltTeam}
          onResume={() => void resumeTeam()}
          onKillCua={confirmKillCua}
        />

        {body ? <TaskBrief value={body} /> : null}

        {task.question ? (
          <QuestionCard task={task} cardRef={questionRef} onFocusInput={revealQuestion} />
        ) : null}

        <View style={{ gap: 9 }}>
          <Conversation
            lines={lines}
            sessions={sessions}
            taskEndedAt={task.endedAt}
            insertions={batchInsertions}
          />
          {lines.length === 0 && batches.length === 0 && !task.question ? (
            <Text style={{ color: theme.faint, fontSize: 13, lineHeight: 19, fontFamily: fonts.body }}>
              还没有调度记录。点「运行」让调度者读需求、拆活并派出执行者。
            </Text>
          ) : null}
        </View>
      </ScrollView>
      </View>

      <TeamReplyBox
        input={input}
        frozen={!!task.archived}
        bottomInset={insets.bottom}
        onInputChange={onInputChange}
        onSend={onSend}
      />
    </KeyboardAvoidingView>
  );
}

function activeTeamHaltMarker(lines: LogLine[]): boolean {
  let lastHalt = -1;
  lines.forEach((line, index) => {
    if (line.kind === "system" && line.text.includes("你按了「停止全组」")) lastHalt = index;
  });
  if (lastHalt < 0) return false;
  return !lines.slice(lastHalt + 1).some((line) => line.kind === "user" || line.kind === "text");
}

function TeamReplyBox({
  input,
  frozen,
  bottomInset,
  onInputChange,
  onSend,
}: {
  input: string;
  frozen: boolean;
  bottomInset: number;
  onInputChange: (text: string) => void;
  onSend: () => void | Promise<void>;
}) {
  const theme = useTheme();
  const boxRef = useRef<View>(null);
  const keyboardOverlap = useAndroidKeyboardOverlap(boxRef);
  // 键盘顶上来之后手势条那一段已被键盘盖住，再留 insets.bottom 只是输入框和键盘之间
  // 一条用不上的空隙。
  const keyboardVisible = useKeyboardVisible();
  if (frozen) {
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
          paddingTop: 12,
          paddingBottom: bottomInset + 12,
          borderTopWidth: 1,
          borderTopColor: theme.line,
          backgroundColor: theme.panel,
        }}
      >
        <Ionicons name="archive" size={14} color={theme.faint} />
        <Text style={{ color: theme.faint, fontSize: 13, fontFamily: fonts.body }}>团队已归档——取消归档后可继续对话</Text>
      </View>
    );
  }
  const enabled = !!input.trim();
  return (
    <View
      ref={boxRef}
      style={{
        paddingHorizontal: 12,
        paddingTop: 8,
        paddingBottom: (keyboardVisible ? 0 : bottomInset) + 8,
        marginBottom: keyboardOverlap,
        borderTopWidth: 1,
        borderTopColor: theme.line,
        backgroundColor: theme.panel,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
        <TextInput
          value={input}
          onChangeText={onInputChange}
          accessibilityLabel="回复调度者"
          placeholder="插一句话：改方向、加要求、直接拍板…"
          placeholderTextColor={theme.faint}
          multiline
          style={{
            flex: 1,
            minHeight: 42,
            maxHeight: 120,
            color: theme.ink,
            backgroundColor: theme.bg,
            borderWidth: 1,
            borderColor: theme.line,
            borderRadius: radius.lg,
            paddingHorizontal: 12,
            paddingVertical: 9,
            fontSize: 15,
            fontFamily: fonts.body,
          }}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="发送给调度者"
          disabled={!enabled}
          onPress={() => void onSend()}
          style={{
            minWidth: 58,
            height: 42,
            alignItems: "center",
            justifyContent: "center",
            paddingHorizontal: 14,
            borderRadius: radius.lg,
            backgroundColor: theme.accent,
            opacity: enabled ? 1 : 0.4,
          }}
        >
          <Text style={{ color: theme.accentFg, fontSize: 14, fontFamily: fonts.bodySemi }}>发送</Text>
        </Pressable>
      </View>
    </View>
  );
}
