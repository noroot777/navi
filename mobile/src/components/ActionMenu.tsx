import { Modal, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { fonts, radius, useTheme } from "@/lib/theme";

export interface MenuItem {
  label: string;
  danger?: boolean;
  onPress: () => void;
}

/** 从底下升上来的一小叠动作，点外面收起。 */
export function ActionMenu({ items, onClose }: { items: MenuItem[]; onClose: () => void }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <Pressable accessibilityRole="button" accessibilityLabel="关闭菜单" onPress={onClose} style={{ flex: 1, backgroundColor: "#00000059" }} />
      <View
        style={{
          backgroundColor: theme.panel,
          borderTopLeftRadius: radius.lg,
          borderTopRightRadius: radius.lg,
          paddingTop: 8,
          paddingBottom: insets.bottom + 8,
        }}
      >
        {items.map((item) => (
          <Pressable
            key={item.label}
            accessibilityRole="button"
            accessibilityLabel={item.label}
            onPress={() => { onClose(); item.onPress(); }}
            style={({ pressed }) => ({ minHeight: 52, justifyContent: "center", paddingHorizontal: 20, backgroundColor: pressed ? theme.raised : "transparent" })}
          >
            <Text style={{ color: item.danger ? theme.danger : theme.ink, fontSize: 16, fontFamily: fonts.body }}>{item.label}</Text>
          </Pressable>
        ))}
      </View>
    </Modal>
  );
}
