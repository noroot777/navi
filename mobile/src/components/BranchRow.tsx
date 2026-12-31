import { useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { fonts, useTheme } from "@/lib/theme";
import type { useTaskBranches } from "@/lib/useTaskBranches";
import { PickRow } from "@/components/PickRow";
import { SelectSheet } from "@/components/SelectSheet";
import { LinkButton } from "@/components/ui";

const FOLLOW = "跟随项目分支（创建时确定）";

/** 新工作区从哪条分支开工。远端分支的成果合进本地同名分支，本地没有就由服务端照远端建一条跟踪它的。 */
export function BranchRow({ refs }: { refs: ReturnType<typeof useTaskBranches> }) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const { base, branches, remoteBranches, refreshRemotes, fetchingRemotes, fetchError, setBase } = refs;
  const remote = branches.includes(base) ? null : remoteBranches.find((b) => b.fullRef === base) ?? null;
  return (
    <>
      <PickRow label="开工分支" value={remote?.ref ?? (base || "跟随项目")} onPress={() => setOpen(true)} />
      {open ? (
        <SelectSheet
          title="开工分支"
          value={base}
          onSelect={setBase}
          onClose={() => setOpen(false)}
          options={[
            { value: "", label: FOLLOW },
            ...branches.map((b) => ({ value: b, label: b })),
            ...remoteBranches.map((b) => ({
              value: b.fullRef,
              label: b.ref,
              detail: branches.includes(b.branch) ? `合入 ${b.branch}` : `合入 ${b.branch}（新建，跟踪 ${b.ref}）`,
            })),
          ]}
          header={refreshRemotes || fetchingRemotes || fetchError ? (
            <View>
              {fetchingRemotes ? (
                <View style={{ minHeight: 44, justifyContent: "center" }}><ActivityIndicator color={theme.muted} /></View>
              ) : refreshRemotes ? (
                <LinkButton label="刷新远端分支" onPress={refreshRemotes} />
              ) : null}
              {fetchError ? <Text style={{ color: theme.danger, fontSize: 13, lineHeight: 19, fontFamily: fonts.body }}>{fetchError}</Text> : null}
            </View>
          ) : undefined}
        />
      ) : null}
    </>
  );
}
