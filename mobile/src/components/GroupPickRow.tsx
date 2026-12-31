import { useEffect, useRef, useState } from "react";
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
  const [creating, setCreating] = useState(false);
  // 建的时候冲着哪一屏：关掉了、另选了、换了项目，建好的只进列表，不动人后来选的。
  const shown = useRef(0);
  useEffect(() => { shown.current += 1; }, [projectId, groupId, open]);
  const groups = all.filter((g) => g.projectId === projectId);
  const current = groups.find((g) => g.id === groupId);

  const create = async () => {
    if (!name.trim() || creating) return;
    const mine = shown.current;
    const wanted = name.trim();
    setCreating(true);
    try {
      const group = await api.createGroup({ name: wanted, mode: "parallel", projectId });
      upsertGroup(group);
      // 建成的那个名字收掉；等的时候已经改写成别的，就留着。
      setName((now) => (now.trim() === wanted ? "" : now));
      if (shown.current !== mine) return;
      onChange(group.id);
      setError(null);
      setOpen(false);
    } catch (e) {
      if (shown.current === mine) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCreating(false);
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
                <Button label={creating ? "新建中…" : "新建"} onPress={() => void create()} disabled={!name.trim() || creating} />
              </View>
              {error ? <Text style={{ color: theme.danger, fontSize: 13, fontFamily: fonts.body }}>{error}</Text> : null}
            </View>
          )}
        />
      ) : null}
    </>
  );
}
