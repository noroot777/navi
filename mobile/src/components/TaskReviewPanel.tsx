// 任务详情里的审查/验证区块：看历轮结论与报告、点开截图。派审查在电脑上做，手机上没有入口。
//
// 手机端一律轮询（用户明确要求不引 SSE）：这里只在**这一轮还在跑**或任务本身在跑时
// 开定时器，其余时候安静等下拉刷新（refreshToken）或回前台时补一次 —— 一个已经收尾
// 的任务不该每 8 秒问一次服务端「有变化吗」。停在已完成的任务上、电脑上又派了一轮审查，也是下拉才看得到
// （用户 2026-12-31 选的；原生应用会自己补读）。
import { useCallback, useEffect, useMemo, useState } from "react";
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
import type { TaskListItem } from "@navi/shared";
import { api } from "@/lib/api";
import { shownReviewRounds, type ReviewReads, type ShownReviewRound } from "@/lib/reviewRounds";
import { fonts, radius, useTheme, type Theme } from "@/lib/theme";
import { MarkdownText } from "@/components/MarkdownText";

const REVIEW_POLL_MS = 8000;

export function TaskReviewPanel({
  task,
  refreshToken = 0,
}: {
  task: TaskListItem;
  /** 变一次 = 外面下拉刷新了一次，这里跟着补拉。 */
  refreshToken?: number;
}) {
  const theme = useTheme();
  // 两处各留各的最近一份：一处没读成，那一处还摆着上回读到的。
  const [read, setRead] = useState<Omit<ReviewReads, "error">>({});
  const rounds = useMemo(() => shownReviewRounds(read.old, read.runs), [read]);
  // 审过好几轮的只摆最近一轮：这一块在最底下，全摆开会把最新那句话顶出屏幕。
  const [all, setAll] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    const { error: reason, ...found } = await api.taskReviews(task.id, task.workflowMode === "free");
    setRead((held) => ({ ...held, ...found }));
    setError(reason ? (reason instanceof Error ? reason.message : String(reason)) : null);
    if (!quiet) setLoading(false);
  }, [task.id, task.workflowMode]);

  useEffect(() => {
    setRead({});
    setAll(false);
    setError(null);
  }, [task.id]);

  // 首次进入/换任务：带加载态整取一次（load 的身份跟着 task.id 变）。
  useEffect(() => {
    void load();
  }, [load]);

  // 有一轮在跑或任务本身在跑，界面会变，才轮询。
  const live = rounds.some((round) => round.verdict === "running")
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
      {error ? <Text style={{ color: theme.danger, fontSize: 13, lineHeight: 19, fontFamily: fonts.body }}>审查记录没读全：{error}</Text> : null}

      {rounds.length > 1 ? (
        <Pressable accessibilityRole="button" onPress={() => setAll((value) => !value)} style={{ minHeight: 36, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ color: theme.muted, fontSize: 13, fontFamily: fonts.bodyMed }}>{all ? "收起之前的审查" : `之前还有 ${rounds.length - 1} 轮审查`}</Text>
        </Pressable>
      ) : null}
      {(all ? rounds : rounds.slice(-1)).map((round) => (
        <ReviewRoundCard key={round.key} taskId={task.id} round={round} />
      ))}
    </View>
  );
}

function ReviewRoundCard({ taskId, round }: { taskId: string; round: ShownReviewRound }) {
  const theme = useTheme();
  // 出了结论的轮次一律默认折叠（与 web 同一条规则，用户 2026-09-02 拍板）：结论在卡头
  // 上就看得见，正文按需展开。还在跑的保持展开，让人跟着看进度。
  const running = round.verdict === "running";
  const [open, setOpen] = useState(running);
  useEffect(() => setOpen(running), [running, round.key]);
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
        accessibilityLabel={`${round.title} ${round.label}`}
        onPress={() => setOpen((value) => !value)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minHeight: 48,
          paddingHorizontal: 14,
          paddingVertical: 7,
        }}
      >
        <View style={{ flex: 1 }}>
          <Text style={{ color: theme.ink, fontSize: 15, fontFamily: fonts.bodyMed }}>{round.title}</Text>
          {round.reviewer ? <Text style={{ color: theme.faint, fontSize: 12, fontFamily: fonts.body }} numberOfLines={1}>{round.reviewer}</Text> : null}
        </View>
        {round.screenshots.length ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
            <Ionicons name="image-outline" size={12} color={theme.faint} />
            <Text style={{ color: theme.faint, fontSize: 10, fontFamily: fonts.body }}>{round.screenshots.length}</Text>
          </View>
        ) : null}
        <Text style={{ flexShrink: 1, textAlign: "right", color: verdictColor(round.verdict, theme), fontSize: 13, fontFamily: fonts.bodyMed }}>{round.label}</Text>
        <Ionicons name={open ? "chevron-up" : "chevron-down"} size={14} color={theme.faint} />
      </Pressable>
      {open ? (
        <View style={{ gap: 10, padding: 14, borderTopWidth: 1, borderTopColor: theme.line }}>
          {round.report.trim() ? (
            <MarkdownText value={round.report} style={{ color: theme.ink, fontSize: 15, lineHeight: 23 }} />
          ) : (
            <Text style={{ color: theme.muted, fontSize: 13, lineHeight: 19, fontFamily: fonts.body }}>{round.missing}</Text>
          )}
          {round.said ? <Text style={{ color: theme.muted, fontSize: 13, lineHeight: 19, fontFamily: fonts.body }}>{round.said}</Text> : null}
          {round.screenshots.length ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
              {round.screenshots.map((name) => (
                <ReviewScreenshot key={name} taskId={taskId} round={round} name={name} />
              ))}
            </ScrollView>
          ) : null}
          {round.expired ? <Text style={{ color: theme.faint, fontSize: 13, fontFamily: fonts.body }}>{round.expired} 张截图过了保留期，已经删掉</Text> : null}
        </View>
      ) : null}
    </View>
  );
}

function ReviewScreenshot({ taskId, round, name }: { taskId: string; round: ShownReviewRound; name: string }) {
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

function verdictColor(verdict: ShownReviewRound["verdict"], theme: Theme): string {
  return { passed: theme.ok, failed: theme.danger, running: theme.run, none: theme.faint }[verdict];
}
