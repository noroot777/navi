import { useState } from "react";
import { Text, View } from "react-native";
import { api } from "@/lib/api";
import { useStore } from "@/lib/store";
import { fonts, useTheme } from "@/lib/theme";
import { groupLabel } from "@/lib/util";
import { PickRow } from "@/components/PickRow";
import { SelectSheet } from "@/components/SelectSheet";
import { Button, Input } from "@/components/ui";

const NONE = "不分组";

/** 放进哪个分组；没有合适的就当场建一个（默认并行），建好即选中。 */
export function GroupPickRow({ projectId, groupId, onChange }: { projectId: string; groupId: string | null; onChange: (id: string | null) => void }) {
  const theme = useTheme();
  const all = useStore((s) => s.groups);
  const upsertGroup = useStore((s) => s.upsertGroup);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const groups = all.filter((g) => g.projectId === projectId);
  const current = groups.find((g) => g.id === groupId);

  const create = async () => {
    if (!name.trim()) return;
    try {
      const group = await api.createGroup({ name: name.trim(), mode: "parallel", projectId });
      upsertGroup(group);
      onChange(group.id);
      setName("");
      setError(null);
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <>
      <PickRow label="分组" value={current ? groupLabel(current) : NONE} onPress={() => setOpen(true)} />
      {open ? (
        <SelectSheet
          title="分组"
          value={groupId ?? ""}
          onSelect={(id) => onChange(id || null)}
          onClose={() => setOpen(false)}
          options={[{ value: "", label: NONE }, ...groups.map((g) => ({ value: g.id, label: groupLabel(g) }))]}
          header={(
            <View style={{ gap: 8 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Input value={name} onChangeText={setName} placeholder="新分组的名字" style={{ flex: 1 }} onSubmitEditing={() => void create()} />
                <Button label="新建" onPress={() => void create()} disabled={!name.trim()} />
              </View>
              {error ? <Text style={{ color: theme.danger, fontSize: 13, fontFamily: fonts.body }}>{error}</Text> : null}
            </View>
          )}
        />
      ) : null}
    </>
  );
}
