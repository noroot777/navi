import { type ComponentProps, useState, useMemo, useCallback, useEffect, useRef } from "react";
import { View, Text, Pressable, SectionList, RefreshControl } from "react-native";
import { Redirect, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { TaskListItem, Group } from "@navi/shared";
import { workersOf } from "@navi/shared/team";
import { getBaseURL } from "@/lib/config";
import { groupActions } from "@/lib/groupActions";
import { currentMachine } from "@/lib/currentMachine";
import { useStore } from "@/lib/store";
import { refreshAll } from "@/lib/data";
import { pauseGroup, runGroup, useMoving } from "@/lib/rows";
import {
  advanceHiddenReveal,
  buildTaskTree,
  keepVisibleFor,
  previewTasksByAge,
  sortForList,
  visibleOnThisMachine,
} from "@/lib/taskTree";
import { useTheme, radius, fonts } from "@/lib/theme";
import { groupLabel } from "@/lib/util";
import { Button } from "@/components/ui";
import { LinkBanner } from "@/components/LinkBanner";
import { LinkWait } from "@/components/LinkWait";
import { MachineGate } from "@/components/MachineGate";
import { MachineWait } from "@/components/MachineWait";
import { SideDrawer } from "@/components/SideDrawer";
import { TaskListRow } from "@/components/TaskListRow";
import { FoldRow, PreviewMoreRow, SectionHeader } from "@/components/TaskSectionHeader";
import { Ionicons } from "@expo/vector-icons";

// 列表 section 的元信息。两种视图:
//   默认视图——置顶区 + 「任务」区(更新时间倒序,不按状态切块) + 底部可折叠「已归档」区;
//   分组视图——每个分组一区(带整组运行/暂停) + 末尾「未分组」区。
//
// 每一节都过同一道年龄闸(见 lib/taskTree),`hidden` 是被闸住的那几条,由尾行负责放出来。
type SectionMeta =
  | { kind: "tree"; key: string; label: string; hidden: TaskListItem[] }
  | { kind: "archived"; key: "archived"; count: number; hidden: TaskListItem[] }
  | { kind: "group"; key: string; group: Group; hidden: TaskListItem[]; canRun: boolean; canPause: boolean }
  | { kind: "ungrouped"; key: "ungrouped"; hidden: TaskListItem[] };

/** 整组运行、暂停。等着回音的淡下去；运行没回音时，暂停照样点得动。 */
function GroupIcon({ move, group }: { move: "run" | "pause"; group: Group }) {
  const running = useMoving("run", group.id), pausing = useMoving("pause", group.id);
  const run = move === "run", waiting = run ? running : pausing;
  const label = run ? (group.paused ? "继续" : "运行") : "暂停";
  return (
    <HeadIcon
      name={run ? "play-outline" : "pause-outline"}
      label={`${waiting ? "正在" : ""}${label}分组：${groupLabel(group)}`}
      disabled={waiting || pausing}
      onPress={() => void (run ? runGroup : pauseGroup)(group.id)}
    />
  );
}

function HeadIcon({ name, label, selected, disabled, onPress }: {
  name: ComponentProps<typeof Ionicons>["name"];
  label: string;
  selected?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={selected === undefined && !disabled ? undefined : { selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => ({
        width: 38,
        height: 38,
        borderRadius: radius.md,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: selected || pressed ? theme.selected : "transparent",
        opacity: disabled ? 0.4 : 1,
      })}
    >
      <Ionicons name={name} size={21} color={theme.ink} />
    </Pressable>
  );
}

export default function TaskListScreen() {
  if (!getBaseURL()) return <Redirect href="/connect" />;
  return <CurrentMachineTasks />;
}

function CurrentMachineTasks() {
  const choosing = useStore((s) => s.choosing !== undefined);
  const generation = useStore((s) => s.generation);
  const known = useStore(() => currentMachine.known());
  const problem = useStore((s) => s.machinesProblem !== null);
  if (choosing && !problem) return <MachineGate />;
  // 按连接换一份：展开过哪几节、刚点开过哪条，都是上一台的。
  return known ? <TaskList key={generation} /> : <MachineWait />;
}

function TaskList() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const theme = useTheme();
  const projects = useStore((s) => s.projects);
  const projectId = useStore((s) => s.projectId);
  const tasks = useStore((s) => s.tasks);
  const groups = useStore((s) => s.groups);
  const loaded = useStore((s) => s.loaded);
  const offline = useStore((s) => s.hubOffline !== null);
  const [refreshing, setRefreshing] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [archivedOpen, setArchivedOpen] = useState(false); // 底部「已归档」区默认折叠
  const [openTeams, setOpenTeams] = useState<Set<string>>(new Set());
  // 年龄闸：手动展开过的分节。超过一天没动的任务默认收在「显示另外 N 条」后面。
  const [previewOpen, setPreviewOpen] = useState<Set<string>>(new Set());
  // 最近从这张列表点进去的那条任务。它要是正被年龄闸藏着，回来时把那一节顶开一次。
  const [lastOpened, setLastOpened] = useState<string | null>(null);
  const [view, setView] = useState<"all" | "group">("all"); // 列表视图:全部 / 按分组
  // 经 Hub、名下不止一台时才有：当前这台的名字，点它换一台。
  const machineName = useStore(() => currentMachine.spokenName());
  const currentProject = projects.find((p) => p.id === projectId) ?? null;

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshAll();
    } catch {
      /* keep stale data on failure */
    }
    setRefreshing(false);
  }, []);

  const sections = useMemo<(SectionMeta & { data: TaskListItem[] })[]>(() => {
    const mine = tasks.filter((t) => t.projectId === projectId);
    // 置顶/等你验收的行永不因旧被藏。判据跟 web 的 keepVisible 同源。
    const keepVisible = keepVisibleFor(tasks);
    const now = Date.now();
    // 每一节都过同一道年龄闸：手动展开过就整节放出来，`hidden` 始终是被闸住的那几条,
    // 尾行据此显示「显示另外 N 条 / 收起」。
    const fold = (key: string, all: TaskListItem[]) => {
      const preview = previewTasksByAge(all, now, keepVisible);
      return { data: previewOpen.has(key) ? all : preview.visible, hidden: preview.hidden };
    };

    // 分组视图:每个分组一区(含空组,便于整组运行/查看结构) + 末尾「未分组」区。归档任务不出现。
    if (view === "group") {
      const active = mine.filter(
        (t) => t.parentId === null && !t.archived && visibleOnThisMachine(t),
      );
      const projGroups = groups
        // team dispatch 自动建的内部组由团队卡管理，不进入普通分组视图。
        .filter((g) => g.projectId === projectId && !g.ownerTaskId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const groupSections = projGroups.map((g) => {
        const members = active.filter((t) => t.groupId === g.id);
        return {
          kind: "group" as const,
          key: g.id,
          group: g,
          ...groupActions(g, members),
          ...fold(g.id, sortForList(members)),
        };
      });
      const ungrouped = sortForList(active.filter((t) => !t.groupId));
      return ungrouped.length
        ? [...groupSections, { kind: "ungrouped" as const, key: "ungrouped" as const, ...fold("ungrouped", ungrouped) }]
        : groupSections;
    }

    // 默认视图：置顶区 +「任务」区。**不按状态切块** —— 排序只认更新时间倒序，刚出事的
    // 任务永远在最上面。等你答复 / 验证未通过这些靠行内的颜色和标识认（lib/statusLine），
    // 不靠位置：按状态提升某一档，就等于把「最近发生了什么」这条唯一可靠的线索打散。
    // 规则与 web 的 taskTreeModel 完全一致，逐条搬在 lib/taskTree.ts。
    const treeSections = buildTaskTree(mine).map((section) => ({
      kind: "tree" as const,
      key: section.key,
      label: section.label,
      ...fold(section.key, section.tasks),
    }));
    const archived = mine
      .filter((t) => t.parentId === null && t.archived)
      .sort((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? ""));
    return archived.length
      ? [
          ...treeSections,
          {
            kind: "archived" as const,
            key: "archived" as const,
            count: archived.length,
            hidden: [],
            data: archivedOpen ? archived : [],
          },
        ]
      : treeSections;
  }, [tasks, groups, projectId, view, archivedOpen, previewOpen]);

  const togglePreview = useCallback(
    (key: string) =>
      setPreviewOpen((current) => {
        const next = new Set(current);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      }),
    [],
  );

  // 点开过的那条任务正被年龄闸藏着时，把它那一节顶开 —— 但**只顶一次**：用户随后手动
  // 收起，不能再被同一条揭示反复扒开，否则收起按钮看起来是坏的（advanceHiddenReveal）。
  const hiddenSection = useMemo(() => {
    if (!lastOpened) return null;
    const hit = sections.find((section) => section.hidden.some((task) => task.id === lastOpened));
    return hit ? hit.key : null;
  }, [sections, lastOpened]);
  const revealKey = hiddenSection ? `${hiddenSection}:${lastOpened}` : null;
  const lastRevealKey = useRef<string | null>(null);
  useEffect(() => {
    const next = advanceHiddenReveal(lastRevealKey.current, revealKey);
    lastRevealKey.current = next.lastKey;
    if (next.reveal && hiddenSection) {
      setPreviewOpen((current) => current.has(hiddenSection) ? current : new Set(current).add(hiddenSection));
    }
  }, [hiddenSection, revealKey]);

  const openTask = useCallback(
    (taskId: string) => {
      setLastOpened(taskId);
      router.push(`/task/${taskId}`);
    },
    [router],
  );

  return (
    <View style={{ flex: 1, backgroundColor: theme.bg }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingTop: insets.top + 6,
          paddingHorizontal: 10,
          paddingBottom: 8,
        }}
      >
        <HeadIcon name="menu" label="打开项目菜单" onPress={() => setDrawerOpen(true)} />
        <View style={{ flex: 1 }}>
          <Text accessibilityRole="header" style={{ color: theme.ink, fontSize: 20, lineHeight: 28, fontFamily: fonts.bodySemi }} numberOfLines={1}>
            {currentProject?.name ?? "Navi"}
          </Text>
          {machineName ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`当前电脑：${machineName}，换一台`}
              onPress={() => router.push("/machines")}
              hitSlop={{ top: 4, bottom: 10, left: 8, right: 8 }}
              style={{ flexDirection: "row", alignItems: "center", gap: 3, alignSelf: "flex-start", maxWidth: "100%" }}
            >
              <Text style={{ color: theme.muted, fontSize: 13, lineHeight: 18, fontFamily: fonts.body, flexShrink: 1 }} numberOfLines={1}>
                {machineName}
              </Text>
              <Ionicons name="chevron-down" size={12} color={theme.faint} />
            </Pressable>
          ) : null}
        </View>
        {view === "group" ? <HeadIcon name="options-outline" label="管理分组" onPress={() => router.push("/groups")} /> : null}
        {projects.length ? (
          <HeadIcon name="albums-outline" label="按分组看" selected={view === "group"} onPress={() => setView((now) => (now === "group" ? "all" : "group"))} />
        ) : null}
      </View>

      {loaded || offline ? <LinkBanner /> : null}

      {/* 一轮都没拉成之前，空列表不等于「还没有项目」。 */}
      {!loaded ? (offline ? null : <LinkWait />) : (
      <SectionList<TaskListItem, SectionMeta>
        sections={sections}
        keyExtractor={(t) => t.id}
        renderItem={({ item }) => {
          const workers = item.mode === "team" ? workersOf(tasks, item.id) : [];
          return (
            <TaskListRow
              task={item}
              workers={workers}
              expanded={openTeams.has(item.id)}
              onToggle={() =>
                setOpenTeams((current) => {
                  const next = new Set(current);
                  next.has(item.id) ? next.delete(item.id) : next.add(item.id);
                  return next;
                })
              }
              onPress={() => openTask(item.id)}
              onWorkerPress={(worker) => openTask(worker.id)}
            />
          );
        }}
        // 展开的团队 + 展开的年龄闸分节都要能让行重画：Set 的引用变了但 VirtualizedList
        // 只按 extraData 判脏，摊平成字符串才不会漏掉「换了一个团队展开」这种同尺寸变化。
        extraData={`${[...openTeams].join(",")}|${[...previewOpen].join(",")}`}
        renderSectionHeader={({ section }) =>
          section.kind === "archived" ? (
            <FoldRow
              label={`已归档 ${section.count}`}
              accessibilityLabel={`${archivedOpen ? "收起" : "展开"}已归档任务，共 ${section.count} 个`}
              expanded={archivedOpen}
              onToggle={() => setArchivedOpen((v) => !v)}
            />
          ) : section.kind === "group" ? (
            <SectionHeader
              label={groupLabel(section.group)}
              right={(
                <>
                  {section.canRun ? <GroupIcon move="run" group={section.group} /> : null}
                  {section.canPause ? <GroupIcon move="pause" group={section.group} /> : null}
                </>
              )}
            />
          ) : section.kind === "ungrouped" ? (
            <SectionHeader label="未分组" />
          ) : sections.some((other) => other.key === "pinned") ? (
            // 没有置顶的就只有这一段，不用报名字。
            <SectionHeader label={section.label} />
          ) : null
        }
        renderSectionFooter={({ section }) => (
          <PreviewMoreRow
            hiddenCount={section.hidden.length}
            expanded={previewOpen.has(section.key)}
            onToggle={() => togglePreview(section.key)}
          />
        )}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={theme.muted} />}
        contentContainerStyle={{ paddingBottom: insets.bottom + 96, flexGrow: 1 }}
        stickySectionHeadersEnabled={false}
        ListEmptyComponent={
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", paddingTop: 80, paddingHorizontal: 32, gap: 16 }}>
            <Text style={{ color: theme.muted, fontSize: 15, fontFamily: fonts.body }}>
              {projects.length === 0 ? "还没有项目" : view === "group" ? "还没有分组" : "这个项目还没有任务"}
            </Text>
            {projects.length === 0 ? (
              <Button label="新建项目" onPress={() => router.push("/project-new")} />
            ) : view === "group" ? (
              <Button label="新建分组" onPress={() => router.push("/groups")} />
            ) : null}
          </View>
        }
      />
      )}

      {projects.length > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="新建任务"
          onPress={() => router.push("/new")}
          style={({ pressed }) => ({
            position: "absolute",
            right: 20,
            bottom: insets.bottom + 20,
            width: 56,
            height: 56,
            borderRadius: 28,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: theme.accent,
            opacity: pressed ? 0.85 : 1,
            shadowColor: "#000",
            shadowOpacity: 0.18,
            shadowRadius: 10,
            shadowOffset: { width: 0, height: 3 },
            elevation: 5,
          })}
        >
          <Ionicons name="add" size={28} color={theme.accentFg} />
        </Pressable>
      )}

      <SideDrawer open={drawerOpen} setOpen={setDrawerOpen} />
    </View>
  );
}
