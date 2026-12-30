// 扫电脑上那张二维码（电脑上的 Navi → 设置 → 默认规则 → 远程访问 → 扫码添加）。相机只在这一屏打开着的时候用，
// 画面不存也不传。
import { useEffect, useRef } from "react";
import { Linking, Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { fonts, radius } from "@/lib/theme";

export const canScan = true;

export function QrScanner({ onScan, onClose }: { onScan: (text: string) => void; onClose: () => void }) {
  const insets = useSafeAreaInsets();
  const [permission, request] = useCameraPermissions();
  const asked = useRef(false);
  const done = useRef(false);
  useEffect(() => {
    if (!permission || permission.granted || !permission.canAskAgain || asked.current) return;
    asked.current = true;
    void request();
  }, [permission, request]);
  // 一张码会连着报好几次，只收第一次。
  const scanned = (text: string) => {
    if (done.current) return;
    done.current = true;
    onScan(text);
  };
  const denied = permission && !permission.granted && (asked.current || !permission.canAskAgain);
  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: "#000" }}>
        {permission?.granted ? (
          <CameraView
            style={StyleSheet.absoluteFill}
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={({ data }) => scanned(data)}
          />
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭扫码"
          onPress={onClose}
          hitSlop={12}
          style={{ position: "absolute", top: insets.top + 8, left: 16, width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center", backgroundColor: "#00000080" }}
        >
          <Ionicons name="close" size={22} color="#FFFFFF" />
        </Pressable>
        <View style={{ flex: 1, justifyContent: "flex-end", paddingHorizontal: 24, paddingBottom: insets.bottom + 24 }} pointerEvents="box-none">
          <View style={{ gap: 12, padding: 16, borderRadius: radius.lg, backgroundColor: "#000000B3" }}>
            <Text style={{ color: "#FFFFFF", fontSize: 15, lineHeight: 23, textAlign: "center", fontFamily: fonts.body }}>
              {denied
                ? "没有相机权限，扫不了码"
                : "在电脑上的 Navi 里打开「设置 → 默认规则 → 远程访问 → 扫码添加」，对准那张二维码"}
            </Text>
            {denied ? (
              <Pressable accessibilityRole="button" onPress={() => void Linking.openSettings()} style={{ alignItems: "center", paddingVertical: 8 }}>
                <Text style={{ color: "#FFFFFF", fontSize: 15, fontFamily: fonts.bodySemi }}>去系统设置里打开</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>
    </Modal>
  );
}
