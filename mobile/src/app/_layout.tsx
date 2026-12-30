import { useEffect, useRef, useState } from "react";
import { AppState, View } from "react-native";
import { Stack, usePathname, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { useFonts, Inter_400Regular, Inter_500Medium, Inter_600SemiBold } from "@expo-google-fonts/inter";
import { loadApiKey, loadBaseURL, loadConnection, loadHubMachine, getBaseURL } from "@/lib/config";
import { currentMachine } from "@/lib/currentMachine";
import { refreshAll } from "@/lib/data";
import { useStore } from "@/lib/store";
import { useTheme, fonts } from "@/lib/theme";
import { GestureHandlerRootView } from "react-native-gesture-handler";

// How often the foregrounded app re-pulls the task list + statuses.
const LIST_POLL_MS = 5000;

/**
 * 换了一台电脑（人切的，或者当前这台被解绑）：开着的任务、表单都是上一台的，一起收掉，退回列表页。直接打开了某一页、
 * 却得先选一台时同样：选电脑在列表页上。
 * 连接页和设置页除外：换连接、断开就发生在那里，办完由它们自己退；还没选电脑的人也得能进去换一个连接。
 */
const STAYS = ["/", "/connect", "/settings"];
function HomeOnSwitch() {
  const router = useRouter();
  const pathname = usePathname();
  const generation = useStore((s) => s.generation);
  const choosing = useStore((s) => s.choosing !== undefined);
  const seen = useRef(generation);
  useEffect(() => {
    if (seen.current === generation && !choosing) return;
    seen.current = generation;
    if (!STAYS.includes(pathname)) router.dismissTo("/");
  }, [choosing, generation, pathname, router]);
  return null;
}

export default function RootLayout() {
  const theme = useTheme();
  const [booted, setBooted] = useState(false);
  const [fontsLoaded] = useFonts({
    Inter_400Regular,
    Inter_500Medium,
    Inter_600SemiBold,
  });

  useEffect(() => {
    (async () => {
      // key 必须和 baseURL 一起在**第一个请求之前**读进内存:api 层是同步取用的,
      // 晚一步的表现是开屏第一轮拉取整片 401,然后才莫名其妙自己好了。
      await loadBaseURL(); // 先读地址：loadApiKey 要看它，没有地址的 key 是上次安装剩下的。
      await Promise.all([loadApiKey(), loadConnection(), loadHubMachine()]);
      currentMachine.restore();
      setBooted(true);
    })();
  }, []);

  // List/status polling — no live connection. While the app is foregrounded we
  // re-pull projects + tasks every few seconds so the list and statuses stay
  // fresh; paused in the background, resumed with an immediate pull on return.
  // (Per-task conversation has its own poll in app/task/[id].tsx.)
  useEffect(() => {
    if (!booted) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const tick = () => { if (getBaseURL()) refreshAll().catch(() => {}); };
    const start = () => {
      if (timer) return;
      tick();
      timer = setInterval(tick, LIST_POLL_MS);
    };
    const stop = () => {
      if (timer) { clearInterval(timer); timer = null; }
    };
    start();
    const sub = AppState.addEventListener("change", (s) => (s === "active" ? start() : stop()));
    return () => {
      stop();
      sub.remove();
    };
  }, [booted]);

  if (!booted || !fontsLoaded) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.bg }}>
        <StatusBar style="auto" />
      </View>
    );
  }

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <StatusBar style="auto" />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: theme.bg },
          headerShadowVisible: false,
          // 只留箭头：上一页没有自己的标题时，这里会冒出路由名。
          headerBackButtonDisplayMode: "minimal",
          headerTitleStyle: { color: theme.ink, fontFamily: fonts.bodySemi },
          headerTintColor: theme.accent,
          contentStyle: { backgroundColor: theme.bg },
        }}
      >
        {/* Task list owns its header (left-aligned big title) — hide the native one. */}
        <Stack.Screen name="index" options={{ headerShown: false }} />
        <Stack.Screen name="connect" options={{ title: "" }} />
        <Stack.Screen name="settings" options={{ title: "设置" }} />
        <Stack.Screen
          name="new"
          options={{
            title: "新建任务",
            presentation: "formSheet",
            sheetAllowedDetents: [0.85, 1],
            sheetGrabberVisible: true,
            sheetCornerRadius: 20,
          }}
        />
        <Stack.Screen
          name="project-new"
          options={{
            headerShown: false,
            presentation: "formSheet",
            sheetAllowedDetents: [0.45, 0.8],
            sheetGrabberVisible: true,
            sheetCornerRadius: 20,
            contentStyle: { backgroundColor: theme.panel },
          }}
        />
        <Stack.Screen name="task/[id]" options={{ title: "" }} />
        <Stack.Screen name="groups" options={{ title: "分组管理" }} />
        <Stack.Screen
          name="machines"
          options={{
            title: "换一台电脑",
            presentation: "formSheet",
            sheetAllowedDetents: [0.5, 0.9],
            sheetGrabberVisible: true,
            sheetCornerRadius: 20,
          }}
        />
      </Stack>
      <HomeOnSwitch />
    </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
