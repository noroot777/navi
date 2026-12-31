import { useEffect, useState, type RefObject } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { TaskListItem } from "@navi/shared";
import { ARCHIVED_QUESTION_HINT, questionAnswerAvailability } from "@navi/shared/questions";
import { alertFailure } from "@/lib/alertFailure";
import { api } from "@/lib/api";
import { StaleConnectionError } from "@/lib/freshness";
import { appendQuestionOption, formatQuestionAnswers } from "@/lib/question";
import { fonts, radius, useTheme } from "@/lib/theme";
import { useDraft } from "@/lib/useDraft";

type Answer = { text?: string; items?: string[] };

// ask_question answers remain one text payload. Multi-question UI only helps the
// user compose that payload without losing the correspondence between questions.
export function QuestionCard({
  task,
  cardRef,
  onFocusInput,
}: {
  task: TaskListItem;
  /** 卡片根节点。外面用它当场量位置，把卡片拉进视野（见 lib/scroll.ts 的 revealNode）。 */
  cardRef?: RefObject<View | null>;
  /** 卡里的输入框拿到焦点了 —— 它在会话流中间，键盘一弹很容易被压在下面。 */
  onFocusInput?: () => void;
}) {
  const theme = useTheme();
  const items = task.questionItems ?? [];
  const isMulti = items.length > 0;
  const availability = questionAnswerAvailability(task);
  const readOnly = availability === "archived";
  const settling = availability === "settling";
  const [sending, setSending] = useState(false);
  // 这是哪一次提问：同样的话再问一次也是另一次。老电脑不说，退到题面。
  const asking = task.questionOccurrence ?? JSON.stringify({
    question: task.question,
    questionOptions: task.questionOptions,
    questionItems: task.questionItems,
  });

  // 写了一半的答复挂在「这个任务的这一次提问」名下：又问了一次自然是空的，离开再回来还在。
  const [answer, setAnswer, holdAnswer] = useDraft<Answer>("answer", `${task.id}\n${asking}`);
  // 发出去的那份：草稿已经扔了，卡片收走之前框里照样给人看着。老电脑分不出是哪一次，任务动过就当又问了一遍。
  const [delivered, setDelivered] = useState<{ asking: string; at: string; answer: Answer } | null>(null);
  const sent = delivered?.asking === asking && (task.questionOccurrence || delivered.at === task.updatedAt) ? delivered.answer : null;
  const shown = sent ?? answer;
  const draft = shown?.text ?? "";
  const itemDrafts = shown?.items ?? items.map(() => "");

  const answerText = isMulti
    ? formatQuestionAnswers(items, itemDrafts)
    : draft.trim();
  const disabled = availability !== "ready" || sending || !!sent;

  const send = async () => {
    // Multi-question answers may intentionally leave every item unanswered; the
    // explicit markers still communicate that choice. A single answer cannot be empty.
    if (disabled || (!isMulti && !answerText)) return;
    setSending(true);
    const dropSent = holdAnswer();
    try {
      await api.answer(task.id, answerText, task.questionOccurrence);
      // Do not mutate the task locally. The normal 5s task poll is authoritative
      // and removes this card once question is cleared by the server.
      setDelivered({ asking, at: task.updatedAt, answer: answer ?? {} });
      dropSent();
    } catch (error) {
      if (error instanceof StaleConnectionError && error.delivered) dropSent();
      alertFailure("答复失败", error);
    } finally {
      setSending(false);
    }
  };

  return (
    <View
      ref={cardRef}
      testID="question-card"
      style={{
        borderRadius: radius.lg,
        backgroundColor: theme.panel,
        paddingHorizontal: 14,
        paddingVertical: 14,
        gap: 12,
      }}
    >

      <Text selectable style={{ color: theme.ink, fontSize: 16, lineHeight: 24, fontFamily: fonts.body }}>
        {task.question}
      </Text>

      {isMulti ? (
        <View style={{ gap: 12 }}>
          {items.map((item, index) => (
            <View
              key={`${asking}\n${index}`}
              style={{
                gap: 8,
                paddingTop: 10,
                borderTopWidth: 1,
                borderTopColor: theme.line,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                <View
                  style={{
                    minWidth: 24,
                    height: 24,
                    paddingHorizontal: 5,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: radius.sm,
                    backgroundColor: theme.raised,
                  }}
                >
                  <Text style={{ color: theme.muted, fontSize: 12, fontFamily: fonts.bodyMed }}>{index + 1}</Text>
                </View>
                <Text style={{ flex: 1, color: theme.ink, fontSize: 15, lineHeight: 23, fontFamily: fonts.body }}>
                  {item.question}
                </Text>
              </View>
              <AnswerEditor
                value={itemDrafts[index] ?? ""}
                options={item.options ?? []}
                disabled={disabled}
                readOnly={readOnly}
                placeholder={settling ? "提问回合还没结束，稍候再答…" : "选择建议或填写这一题（可留空）"}
                accessibilityLabel={`问题 ${index + 1} 的答复`}
                onFocus={onFocusInput}
                onChange={(next) =>
                  setAnswer((current) => {
                    const copy = items.map((_, at) => current?.items?.[at] ?? "");
                    copy[index] = next;
                    return { items: copy };
                  })
                }
              />
            </View>
          ))}
          {!readOnly && <Text style={{ color: theme.faint, fontSize: 12, lineHeight: 17, fontFamily: fonts.body }}>
            没填的会写成「(未答)」
          </Text>}
        </View>
      ) : (
        <AnswerEditor
          key={asking}
          value={draft}
          options={task.questionOptions ?? []}
          disabled={disabled}
          readOnly={readOnly}
          placeholder={
            settling
              ? "提问回合还没结束，稍候再答…"
              : (task.questionOptions?.length ?? 0) > 0
                ? "选择建议，或写下自己的答复"
                : "写下答复"
          }
          accessibilityLabel="问题答复"
          onFocus={onFocusInput}
          onChange={(text) => setAnswer({ text })}
        />
      )}

      {readOnly ? <Text selectable style={{ color: theme.muted, fontSize: 12, lineHeight: 18, fontFamily: fonts.body }}>
        {ARCHIVED_QUESTION_HINT}
      </Text> : <Pressable
        accessibilityRole="button"
        accessibilityLabel="发送答复"
        onPress={() => void send()}
        disabled={disabled || (!isMulti && !answerText)}
        style={{
          alignSelf: "flex-end",
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 14,
          paddingVertical: 10,
          borderRadius: radius.md,
          backgroundColor: theme.accent,
          opacity: disabled || (!isMulti && !answerText) ? 0.4 : 1,
        }}
      >
        <Text style={{ color: theme.accentFg, fontSize: 15, fontFamily: fonts.bodySemi }}>
          {sent ? "已发送，等待刷新" : sending ? "发送中…" : "发送答复"}
        </Text>
      </Pressable>}
    </View>
  );
}

function AnswerEditor({
  value,
  options,
  disabled,
  readOnly,
  placeholder,
  accessibilityLabel,
  onChange,
  onFocus,
}: {
  value: string;
  options: string[];
  disabled: boolean;
  readOnly: boolean;
  placeholder: string;
  accessibilityLabel: string;
  onChange: (value: string) => void;
  onFocus?: () => void;
}) {
  const theme = useTheme();
  const [selectedOption, setSelectedOption] = useState<number | null>(null);
  const optionsKey = JSON.stringify(options);

  useEffect(() => setSelectedOption(null), [optionsKey]);

  const chooseOption = (index: number, option: string) => {
    // Suggestions are editable shortcuts, never one-tap decisions. Preserve any
    // existing answer and append the exact option text on its own line.
    const next = appendQuestionOption(value, option);
    onChange(next);
    setSelectedOption(index);
  };

  return (
    <View style={{ gap: 8 }}>
      {options.length > 0 ? (
        <View style={{ gap: 6 }}>
          {options.map((option, index) => {
            const selected = selectedOption === index;
            return readOnly ? (
              <View key={`${index}-${option}`} style={{ flexDirection: "row", gap: 8, paddingVertical: 6 }}>
                <Text style={{ color: theme.muted, fontSize: 13, lineHeight: 21, fontFamily: fonts.bodyMed }}>{index + 1}</Text>
                <Text selectable style={{ flex: 1, color: theme.ink, fontSize: 15, lineHeight: 21, fontFamily: fonts.body }}>{option}</Text>
              </View>
            ) : (
              <Pressable
                key={`${index}-${option}`}
                accessibilityRole="button"
                accessibilityState={{ disabled, selected }}
                accessibilityHint="填入答复输入框，不会立即发送"
                disabled={disabled}
                onPress={() => chooseOption(index, option)}
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: 8,
                  minHeight: 44,
                  paddingHorizontal: 10,
                  paddingVertical: 9,
                  borderRadius: radius.md,
                  backgroundColor: selected ? theme.selected : theme.raised,
                  opacity: disabled ? 0.45 : 1,
                }}
              >
                <Text style={{ color: theme.muted, fontSize: 13, lineHeight: 21, fontFamily: fonts.bodyMed }}>
                  {index + 1}
                </Text>
                <Text style={{ flex: 1, color: theme.ink, fontSize: 15, lineHeight: 21, fontFamily: fonts.body }}>
                  {option}
                </Text>
                {selected ? <Ionicons name="checkmark" size={16} color={theme.ink} /> : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {!readOnly && <TextInput
        value={value}
        onChangeText={(next) => {
          onChange(next);
          if (selectedOption !== null && !next.includes(options[selectedOption] ?? "")) setSelectedOption(null);
        }}
        editable={!disabled}
        accessibilityLabel={accessibilityLabel}
        onFocus={onFocus}
        placeholder={placeholder}
        placeholderTextColor={theme.faint}
        multiline
        textAlignVertical="top"
        style={{
          minHeight: 72,
          maxHeight: 150,
          color: theme.ink,
          backgroundColor: theme.raised,
          borderRadius: radius.md,
          paddingHorizontal: 11,
          paddingVertical: 9,
          fontSize: 16,
          lineHeight: 23,
          fontFamily: fonts.body,
          opacity: disabled ? 0.55 : 1,
        }}
      />}
    </View>
  );
}
