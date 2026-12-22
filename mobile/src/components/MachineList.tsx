import { Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { machineLabel, machineSeenText, type MachineRef } from "@/lib/machines";
import { useStore } from "@/lib/store";
import { fonts, radius, useTheme } from "@/lib/theme";
import { ConnDot } from "@/components/ui";

/** 名下的电脑，一行一台。不在线的也能选：先看着它，连回来自己就好了。 */
export function MachineList({ onPick }: { onPick: (machine: MachineRef) => void }) {
  const theme = useTheme();
  const machines = useStore((s) => s.machines);
  const current = useStore((s) => s.machine);
  return (
    <View style={{ gap: 4 }}>
      {(machines ?? []).map((machine) => {
        const label = machineLabel(machine, machines ?? []);
        const seen = machineSeenText(machine);
        const selected = machine.id === current?.id;
        return (
          <Pressable
            key={machine.id}
            accessibilityRole="button"
            accessibilityLabel={`${label}，${seen}`}
            accessibilityState={{ selected }}
            onPress={() => onPick(machine)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingHorizontal: 14,
              paddingVertical: 13,
              borderRadius: radius.md,
              backgroundColor: pressed || selected ? theme.raised : "transparent",
            })}
          >
            <ConnDot connected={machine.online} />
            <View style={{ flex: 1, gap: 3 }}>
              <Text style={{ color: theme.ink, fontSize: 16, fontFamily: fonts.bodyMed }}>{label}</Text>
              {machine.online ? null : <Text style={{ color: theme.faint, fontSize: 12, fontFamily: fonts.body }}>{seen}</Text>}
            </View>
            {selected ? <Ionicons name="checkmark" size={18} color={theme.accent} /> : null}
          </Pressable>
        );
      })}
    </View>
  );
}
