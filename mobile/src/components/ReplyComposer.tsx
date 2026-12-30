// 单飞任务详情的底部回复区：待发送托盘（定时/排队消息）+ `/` 技能候选 + 输入行。
// 从 app/task/[id].tsx 拆出来 —— 那个文件已经贴着单文件行数上限，而这一块跟会话渲染
// 没有耦合，只吃 props。
import { useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { ScheduledMessage, TaskListItem } from "@navi/shared";
import { useAndroidKeyboardOverlap, useKeyboardVisible } from "@/lib/keyboard";
import { fonts, useTheme } from "@/lib/theme";
import type { DraftUpdate } from "@/lib/useDraft";
import { DateTimeButton } from "@/components/DateTimeField";
import { MonitorStrip } from "@/components/MonitorStrip";
import { PendingMessageTray } from "@/components/PendingMessageTray";
import { SkillSuggestions, applySlashPick } from "@/components/SkillSuggestions";

// 两行半：再多就在里面滚，露着半行让人看得出下面还有。
const PILE_HEIGHT = 126;

export function ReplyComposer({
  task,
  input,
  pending,
  queueing,
  frozen,
  dispatchedWorker,
  bottomInset,
  onInputChange,
  onSend,
  onPendingRemoved,
  onPendingReload,
}: {
  task: TaskListItem;
  input: string;
  pending: ScheduledMessage[];
  /** 任务在跑：这一条会落成排队消息，按钮文案跟着改口。 */
  queueing: boolean;
  /** 已归档（只读）：整条输入区换成一句说明。 */
  frozen: boolean;
  dispatchedWorker: boolean;
  bottomInset: number;
  onInputChange: (next: DraftUpdate<string>) => void;
  onSend: (sendAt?: Date) => void;
  onPendingRemoved: (messageId: string) => void;
  onPendingReload: () => void;
}) {
  const theme = useTheme();
  const composerRef = useRef<View>(null);
  const [piled, setPiled] = useState(false);
  const keyboardOverlap = useAndroidKeyboardOverlap(composerRef);
  // 键盘顶上来之后手势条那一段已经被盖住，再留 insets.bottom 就是输入框和键盘之间一
  // 条谁也用不上的空隙（iPhone 上白白吃掉 34pt）。
  const keyboardVisible = useKeyboardVisible();
  const paddingBottom = (keyboardVisible ? 0 : bottomInset) + 8;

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
          backgroundColor: theme.bg,
        }}
      >
        <Text style={{ color: theme.faint, fontSize: 13, fontFamily: fonts.body }}>
          {dispatchedWorker ? "已由所属团队归档" : "取消归档后可以继续对话"}
        </Text>
      </View>
    );
  }

  const enabled = !!input.trim();
  return (
    <View
      ref={composerRef}
      style={{
        paddingHorizontal: 12,
        paddingTop: 8,
        paddingBottom,
        marginBottom: keyboardOverlap,
        borderTopWidth: 1,
        borderTopColor: theme.line,
        backgroundColor: theme.bg,
      }}
    >
      {/* 排得再多，会话和输入框都还在。 */}
      <ScrollView
        testID="reply-pile"
        keyboardShouldPersistTaps="handled"
        onContentSizeChange={(_, height) => setPiled(height > 0)}
        style={{ flexGrow: 0, maxHeight: PILE_HEIGHT, marginBottom: piled ? 8 : 0 }}
        contentContainerStyle={{ gap: 8 }}
      >
        <MonitorStrip taskId={task.id} visible={!task.archived} />

        <PendingMessageTray
          messages={pending}
          onRemoved={onPendingRemoved}
          onReload={onPendingReload}
          onRestoreText={(restored) => onInputChange((typed) => (typed?.trim() ? `${restored}\n\n${typed}` : restored))}
        />
      </ScrollView>

      <View style={{ gap: 8 }}>
        <SkillSuggestions
          agentType={task.agentType}
          projectId={task.projectId}
          value={input}
          onPick={(command) => onInputChange(applySlashPick(input, command))}
        />

        <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
          <TextInput
            value={input}
            onChangeText={onInputChange}
            accessibilityLabel="回复这个任务"
            placeholder={queueing ? "正在跑，发送后排队等它" : "回复"}
            placeholderTextColor={theme.faint}
            multiline
            style={{
              flex: 1,
              minHeight: 42,
              maxHeight: 120,
              color: theme.ink,
              backgroundColor: theme.raised,
              borderRadius: 21,
              paddingHorizontal: 16,
              paddingTop: 10,
              paddingBottom: 10,
              fontSize: 16,
              fontFamily: fonts.body,
            }}
          />
          {/* 定时发送：对 running 任务也允许排定时（后端允许），写了字才摆出来。 */}
          {enabled ? (
            <DateTimeButton
              defaultValue={() => new Date(Date.now() + 3600_000)}
              minimumDate={new Date()}
              onPick={(at) => onSend(at)}
            >
              <View style={{ width: 36, height: 42, alignItems: "center", justifyContent: "center" }}>
                <Ionicons name="time-outline" size={22} color={theme.muted} />
              </View>
            </DateTimeButton>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={queueing ? "排队发送" : "发送回复"}
            accessibilityState={{ disabled: !enabled }}
            onPress={() => onSend()}
            disabled={!enabled}
            hitSlop={4}
            style={{
              width: 42,
              height: 42,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 21,
              backgroundColor: enabled ? theme.accent : theme.raised,
            }}
          >
            <Ionicons name="arrow-up" size={22} color={enabled ? theme.accentFg : theme.faint} />
          </Pressable>
        </View>
      </View>
    </View>
  );
}
