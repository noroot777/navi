// 任务详情里的审查/验证区块：看历轮结论与报告、点开截图。派审查在电脑上做，手机上没有入口。
//
// 手机端一律轮询（用户明确要求不引 SSE）：这里只在**这一轮还在跑**或任务本身在跑时
// 开定时器，其余时候安静等下拉刷新（refreshToken）或回前台时补一次 —— 一个已经收尾
// 的任务不该每 8 秒问一次服务端「有变化吗」。
import { useCallback, useEffect, useState } from "react";
import {
  AppState,
  Image,
  Modal,
  Pressable,
  ScrollView,
  Text,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type {
  TaskListItem,
  TaskReviewInfo,
  TaskReviewRound,
} from "@navi/shared";
import { api } from "@/lib/api";
import { fonts, radius, useTheme, type Theme } from "@/lib/theme";
import { MarkdownText } from "@/components/MarkdownText";

const REVIEW_POLL_MS = 8000;
// 一轮审查「还没收尾」的状态集合。就地验证没有独立任务行，服务端把这一格当成
// 「这一轮跑完没有」来填（running / done），与历史的独立审查任务同一套判据。
const REVIEW_IN_FLIGHT = new Set(["backlog", "queued", "running", "paused"]);

export function TaskReviewPanel({
  task,
  refreshToken = 0,
}: {
  task: TaskListItem;
  /** 变一次 = 外面下拉刷新了一次，这里跟着补拉。 */
  refreshToken?: number;
}) {
  const theme = useTheme();
  const [info, setInfo] = useState<TaskReviewInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      setInfo(await api.taskReview(task.id));
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [task.id]);

  useEffect(() => {
    setInfo(null);
    setError(null);
  }, [task.id]);

  // 首次进入/换任务：带加载态整取一次（load 的身份跟着 task.id 变）。
  useEffect(() => {
    void load();
  }, [load]);

  const rounds = info?.rounds ?? [];
  const activeRound = rounds.find((round) => REVIEW_IN_FLIGHT.has(round.reviewTaskStatus));
  // 有一轮在跑或任务本身在跑，界面会变，才轮询。
  const live = !!activeRound
    || !!task.verifyRound
    || task.status === "running"
    || task.status === "queued";

  // 外面下拉刷新了一次，跟着静默补一次。0 是初始值，不算一次刷新。
  useEffect(() => {
    if (!refreshToken) return;
    void load(true);
  }, [refreshToken, load]);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") void load(true);
    });
    if (!live) return () => sub.remove();
    const timer = setInterval(() => void load(true), REVIEW_POLL_MS);
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [live, load]);

  // 一轮都没有就整块不出现（读完再判，免得先闪一下再消失）。
  if (rounds.length === 0 && (loading || !error)) return null;

  return (
    <View style={{ gap: 10, marginTop: 8 }}>
      {error ? <Text style={{ color: theme.danger, fontSize: 13, lineHeight: 19, fontFamily: fonts.body }}>读取验证记录失败：{error}</Text> : null}

      {rounds.map((round) => (
        <ReviewRoundCard key={`${round.round}-${round.where}`} taskId={task.id} round={round} />
      ))}
    </View>
  );
}

function ReviewRoundCard({ taskId, round }: { taskId: string; round: TaskReviewRound }) {
  const theme = useTheme();
  // 出了结论的轮次一律默认折叠（与 web 同一条规则，用户 2026-09-02 拍板）：结论在卡头
  // 上就看得见，正文按需展开。还在跑的保持展开，让人跟着看进度。
  const [open, setOpen] = useState(round.conclusion === null);
  useEffect(() => setOpen(round.conclusion === null), [round.conclusion, round.round]);
  const state = roundState(round, theme);
  return (
    <View
      style={{
        overflow: "hidden",
        borderRadius: radius.lg,
        backgroundColor: theme.panel,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`第 ${round.round} 轮 ${state.label}`}
        onPress={() => setOpen((value) => !value)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minHeight: 48,
          paddingHorizontal: 14,
        }}
      >
        <Text style={{ flex: 1, color: theme.ink, fontSize: 15, fontFamily: fonts.bodyMed }}>
          第 {round.round} 轮验证
        </Text>
        {round.screenshots.length ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
            <Ionicons name="image-outline" size={12} color={theme.faint} />
            <Text style={{ color: theme.faint, fontSize: 10, fontFamily: fonts.body }}>{round.screenshots.length}</Text>
          </View>
        ) : null}
        <Text style={{ color: state.color, fontSize: 13, fontFamily: fonts.bodyMed }}>{state.label}</Text>
        <Ionicons name={open ? "chevron-up" : "chevron-down"} size={14} color={theme.faint} />
      </Pressable>
      {open ? (
        <View style={{ gap: 10, padding: 14, borderTopWidth: 1, borderTopColor: theme.line }}>
          {round.reportMarkdown.trim() ? (
            <MarkdownText value={round.reportMarkdown} style={{ color: theme.ink, fontSize: 15, lineHeight: 23 }} />
          ) : (
            <Text style={{ color: theme.faint, fontSize: 12, fontFamily: fonts.body }}>
              {round.conclusion === null ? "报告要等这一轮收尾才写。" : "这一轮没有留下报告正文。"}
            </Text>
          )}
          {round.screenshots.length ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
              {round.screenshots.map((name) => (
                <ReviewScreenshot key={name} taskId={taskId} round={round.round} name={name} />
              ))}
            </ScrollView>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function ReviewScreenshot({ taskId, round, name }: { taskId: string; round: number; name: string }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);
  const source = api.taskReviewFileSource(taskId, round, name);
  return (
    <>
      <Pressable
        accessibilityRole="imagebutton"
        accessibilityLabel={`查看截图 ${name}`}
        onPress={() => setOpen(true)}
        style={{ width: 124, gap: 5 }}
      >
        <Image
          source={source}
          resizeMode="cover"
          style={{
            width: 124,
            height: 78,
            borderRadius: radius.sm,
            borderWidth: 1,
            borderColor: theme.line,
            backgroundColor: theme.raised,
          }}
        />
        <Text style={{ color: theme.faint, fontSize: 10, fontFamily: fonts.body }} numberOfLines={1}>
          {name}
        </Text>
      </Pressable>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <View
          style={{
            flex: 1,
            backgroundColor: "#000000DD",
            paddingHorizontal: 14,
            paddingTop: insets.top,
            paddingBottom: insets.bottom + 14,
            justifyContent: "center",
          }}
        >
          {/* 关闭键原来钉在 top:48：灵动岛机型（状态栏 59）会被岛压住一角，SE（20）
              又飘在半空。跟着 insets 走。 */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭截图"
            onPress={() => setOpen(false)}
            hitSlop={8}
            style={{ position: "absolute", top: insets.top + 8, right: 14, zIndex: 1, padding: 10 }}
          >
            <Ionicons name="close" size={28} color="#FFFFFF" />
          </Pressable>
          <Image source={source} resizeMode="contain" style={{ width: "100%", height: "82%" }} />
          <Text style={{ color: "#FFFFFFAA", fontSize: 12, fontFamily: fonts.body, textAlign: "center" }} numberOfLines={2}>
            {name}
          </Text>
        </View>
      </Modal>
    </>
  );
}

function roundState(round: TaskReviewRound, theme: Theme): { label: string; color: string } {
  if (round.conclusion === "verified") return { label: "已通过", color: theme.ok };
  if (round.conclusion === "verify_failed") return { label: "未通过", color: theme.danger };
  if (REVIEW_IN_FLIGHT.has(round.reviewTaskStatus)) return { label: "进行中", color: theme.run };
  return { label: "无结论", color: theme.faint };
}
