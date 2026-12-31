import { useState } from "react";
import { View, Text, ScrollView, Pressable, TextInput, Alert } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import type { Group, TaskListItem } from "@navi/shared";
import { alertFailure } from "@/lib/alertFailure";
import { api } from "@/lib/api";
import { groupActions } from "@/lib/groupActions";
import { useStore } from "@/lib/store";
import { deleteGroup, patchGroup, pauseGroup, runGroup, useMoving } from "@/lib/rows";
import { useTheme, radius, fonts } from "@/lib/theme";
import { Button } from "@/components/ui";
import { MachinePage } from "@/components/MachinePage";

// 分组管理：重命名、并行↔串行、看成员数、整组运行/暂停、删除（成员保留，只解绑）。底部内联新建。
// 分组是临时批容器，无归档概念。
export default function GroupsScreen() {
  return <MachinePage><Groups /></MachinePage>;
}

function Groups() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const projectId = useStore((s) => s.projectId);
  const groups = useStore((s) => s.groups);
  const tasks = useStore((s) => s.tasks);
  const addGroup = useStore((s) => s.addGroup);
  const [newName, setNewName] = useState("");

  const mine = groups.filter((g) => g.projectId === projectId);
  const members = (id: string) => tasks.filter((t) => t.groupId === id && !t.archived);

  const del = (g: Group) =>
    Alert.alert("删除分组", `确定删除分组「${g.name}」？组内 ${members(g.id).length} 个任务不会被删除，只会取消分组。`, [
      { text: "取消", style: "cancel" },
      {
        text: "删除",
        style: "destructive",
        onPress: () => void deleteGroup(g.id),
      },
    ]);
  const create = async () => {
    const name = newName.trim();
    if (!name || !projectId) return;
    setNewName("");
    try {
      addGroup(await api.createGroup({ name, mode: "parallel", projectId }));
    } catch (e) {
      alertFailure("新建失败", e);
    }
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.bg }}
      contentContainerStyle={{ padding: 16, gap: 10, paddingBottom: insets.bottom + 24 }}
      keyboardShouldPersistTaps="handled"
    >
      {mine.length === 0 ? (
        <Text style={{ color: theme.faint, fontSize: 13, lineHeight: 20 }}>
          还没有分组。分组把一批任务打包，按并行或串行整组运行。
        </Text>
      ) : null}

      {mine.map((g) => (
        <GroupRow
          key={g.id}
          group={g}
          members={members(g.id)}
          onPatch={(p) => patchGroup(g.id, p)}
          onRun={() => void runGroup(g.id)}
          onPause={() => void pauseGroup(g.id)}
          onDelete={() => del(g)}
        />
      ))}

      {/* 内联新建 */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 6 }}>
        <TextInput
          value={newName}
          onChangeText={setNewName}
          onSubmitEditing={create}
          placeholder="新建分组"
          placeholderTextColor={theme.faint}
          style={{
            flex: 1,
            color: theme.ink,
            backgroundColor: theme.raised,
            borderRadius: radius.lg,
            paddingHorizontal: 14,
            paddingVertical: 11,
            fontSize: 15,
            fontFamily: fonts.body,
          }}
        />
        <Button label="新建" onPress={create} disabled={!newName.trim()} />
      </View>
    </ScrollView>
  );
}

function GroupRow({
  group,
  members,
  onPatch,
  onRun,
  onPause,
  onDelete,
}: {
  group: Group;
  members: TaskListItem[];
  onPatch: (p: Partial<Pick<Group, "name" | "mode">>) => Promise<boolean>;
  onRun: () => void;
  onPause: () => void;
  onDelete: () => void;
}) {
  const theme = useTheme();
  // 正在打的那一份；没在改就照电脑上的写。
  const [typed, setTyped] = useState<string | null>(null);
  const { canRun, canPause } = groupActions(group, members);
  const saving = useMoving("set", group.id), running = useMoving("run", group.id), pausing = useMoving("pause", group.id);
  const deleting = useMoving("delete", group.id);
  // 上一笔没回音，设置先锁着；暂停不锁。
  const locked = saving || deleting;
  const save = (patch: Partial<Pick<Group, "name" | "mode">>) => {
    const name = typed?.trim();
    const wanted = { ...patch, ...(name && name !== group.name ? { name } : {}) };
    if (locked) return;
    if (!Object.keys(wanted).length) setTyped(null);
    else void onPatch(wanted).then(() => setTyped(null));
  };
  const commit = () => save({});
  return (
    <View
      style={{
        gap: 10,
        borderRadius: radius.lg,
        backgroundColor: theme.panel,
        paddingHorizontal: 16,
        paddingVertical: 12,
      }}
    >
      {/* 名称（可改） + 删除 */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <TextInput
          value={typed ?? group.name}
          onChangeText={setTyped}
          editable={!locked}
          onEndEditing={commit}
          onBlur={commit}
          placeholder="分组名"
          placeholderTextColor={theme.faint}
          style={{ flex: 1, color: theme.ink, fontSize: 15, fontFamily: fonts.bodySemi, paddingVertical: 2 }}
        />
        <Pressable accessibilityRole="button" accessibilityLabel={`删除分组：${group.name}`} onPress={onDelete} disabled={locked} hitSlop={8} style={{ opacity: locked ? 0.4 : 1 }}>
          <Ionicons name="trash-outline" size={18} color={theme.faint} />
        </Pressable>
      </View>

      {/* 并行/串行 + 任务数 + 运行/暂停 */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <View
          style={{
            flexDirection: "row",
            borderRadius: radius.sm,
            backgroundColor: theme.raised,
            opacity: locked ? 0.5 : 1,
          }}
        >
          {(["parallel", "serial"] as const).map((m) => (
            <Pressable
              key={m}
              accessibilityRole="button"
              accessibilityLabel={`${group.name}的运行模式：${m === "parallel" ? "并行" : "串行"}`}
              accessibilityState={{ selected: group.mode === m, disabled: locked }}
              disabled={locked}
              onPress={() => { if (group.mode !== m) save({ mode: m }); }}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderRadius: radius.sm,
                backgroundColor: group.mode === m ? theme.selected : "transparent",
              }}
            >
              <Text
                style={{ color: group.mode === m ? theme.ink : theme.muted, fontSize: 13, fontFamily: group.mode === m ? fonts.bodyMed : fonts.body }}
              >
                {m === "parallel" ? "并行" : "串行"}
              </Text>
            </Pressable>
          ))}
        </View>
        <Text style={{ color: theme.muted, fontSize: 13, fontFamily: fonts.body }}>{saving ? "保存中…" : deleting ? "正在删除…" : `${members.length} 个任务`}</Text>
        <View style={{ flex: 1 }} />
        {canPause ? <GroupBtn icon="pause" label={pausing ? "正在暂停…" : "暂停"} groupName={group.name} disabled={pausing} onPress={onPause} /> : null}
        {canRun ? <GroupBtn icon="play" label={running ? "正在启动…" : group.paused ? "继续" : "运行"} groupName={group.name} disabled={running || pausing} onPress={onRun} /> : null}
      </View>
    </View>
  );
}

function GroupBtn({ icon, label, groupName, disabled, onPress }: { icon: "play" | "pause"; label: string; groupName: string; disabled: boolean; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label}分组：${groupName}`}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: radius.md,
        backgroundColor: pressed ? theme.selected : theme.raised,
        opacity: disabled ? 0.5 : 1,
      })}
    >
      <Ionicons name={icon} size={13} color={theme.ink} />
      <Text style={{ color: theme.ink, fontSize: 13, fontFamily: fonts.bodyMed }}>{label}</Text>
    </Pressable>
  );
}
