// 连上一台 Navi：自己电脑上的（局域网、Tailscale），或者自己部署的 Hub。填的是哪一种由那个地址自己答，不让人选。
// 每一步怎么判在 lib/connect.ts，这里只画走到哪一步。
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, KeyboardAvoidingView, Linking, ScrollView, Text, View } from "react-native";
import { Stack, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { readAddress } from "@/lib/address";
import { api, ApiError } from "@/lib/api";
import { getApiKey, getBaseURL } from "@/lib/config";
import { ConnectError, knock, submitKey, type ConnectStep } from "@/lib/connect";
import { connectTo, refreshAll } from "@/lib/data";
import { keyboardAvoidingBehavior, useKeyboardOffset } from "@/lib/keyboard";
import { INSTALL_URL } from "@/lib/links";
import { fonts, useTheme } from "@/lib/theme";
import { KeyStep, PairStep } from "@/components/ConnectSteps";
import { canScan, QrScanner } from "@/components/QrScanner";
import { Button, Input, LinkButton } from "@/components/ui";

const CLAIM_EVERY_MS = 2_000;

export default function Connect() {
  const router = useRouter();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const keyboardOffset = useKeyboardOffset();
  const current = getBaseURL();
  const [input, setInput] = useState(current ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<Exclude<ConnectStep, { kind: "connected" }> | null>(null);
  const [scanning, setScanning] = useState(false);
  // 每动一次手换一个号：返回、改了地址以后，上一次还没答完的结果不能再把页面带走。
  const attempt = useRef(0);
  useEffect(() => () => { attempt.current += 1; }, []);

  const advance = useCallback(async (next: ConnectStep) => {
    if (next.kind !== "connected") return setStep(next);
    const saved = await connectTo({ baseURL: next.url, apiKey: next.credential, kind: next.via });
    if (!saved) Alert.alert("已经连上，但没能存进手机", "这次照常用，下次打开要重新连接。");
    // 拉不到（自己那台不在线、还得先选一台）由列表页说。
    refreshAll().catch(() => {});
    router.dismissTo("/");
  }, [router]);

  const go = useCallback(async (work: () => Promise<ConnectStep>) => {
    const mine = ++attempt.current;
    setBusy(true);
    setError(null);
    try {
      const next = await work();
      if (mine === attempt.current) await advance(next);
    } catch (e) {
      if (mine === attempt.current) {
        // 前两种的话是写给人看的（ApiError 里是那台 Navi 自己说的原因）。
        setError(e instanceof ConnectError || e instanceof ApiError ? e.message : `没连上：${e instanceof Error ? e.message : String(e)}`);
      }
    } finally {
      if (mine === attempt.current) setBusy(false);
    }
  }, [advance]);

  const connect = (text: string) => {
    const address = readAddress(text);
    if (!address) return setError("这不像一个地址。填电脑的 Tailscale 或局域网地址，或者 Hub 的网址");
    const url = getBaseURL();
    const key = getApiKey();
    void go(() => knock(api, address, url && key ? { url, key } : null));
  };

  const back = () => {
    attempt.current += 1;
    setBusy(false);
    setError(null);
    setStep(null);
  };

  // 等电脑那边点头。
  const pairing = step?.kind === "pair" ? step : null;
  useEffect(() => {
    if (!pairing) return;
    let alive = true;
    let asking = false;
    const check = async () => {
      if (asking) return;
      asking = true;
      // 问不到（断网、那边正在重启）：下一轮再问。
      const claim = await api.pairClaim(pairing.url, pairing.ticket).catch(() => null);
      asking = false;
      if (!alive || !claim || claim.status === "pending") return;
      alive = false;
      if (claim.status === "approved") {
        await advance({ kind: "connected", url: pairing.url, credential: claim.token, via: "direct" });
      } else {
        setStep(null);
        setError(claim.status === "denied" ? "电脑上拒绝了这次申请" : "等太久，这次申请过期了，再连一次");
      }
    };
    const timer = setInterval(() => void check(), CLAIM_EVERY_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [pairing, advance]);

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: theme.bg }}
      behavior={keyboardAvoidingBehavior}
      keyboardVerticalOffset={keyboardOffset}
    >
      <Stack.Screen options={{ headerShown: router.canGoBack() }} />
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          flexGrow: 1,
          paddingHorizontal: 24,
          paddingTop: router.canGoBack() ? 24 : insets.top + 72,
          paddingBottom: insets.bottom + 24,
        }}
      >
        {step?.kind === "key" ? (
          <KeyStep
            url={step.url}
            ask={step.ask}
            busy={busy}
            onSubmit={(key) => void go(() => submitKey(api, step.url, step.ask, key))}
            onBack={back}
          />
        ) : pairing ? (
          <PairStep
            url={pairing.url}
            ticket={pairing.ticket}
            onKey={() => setStep({ kind: "key", url: pairing.url, ask: "access" })}
            onBack={back}
          />
        ) : (
          <View style={{ gap: 18 }}>
            <Text accessibilityRole="header" style={{ color: theme.ink, fontSize: 28, lineHeight: 38, fontFamily: fonts.bodySemi }}>
              连接到 Navi
            </Text>
            <Input
              value={input}
              onChangeText={(text) => { setInput(text); setError(null); }}
              accessibilityLabel="地址"
              placeholder="电脑地址或 Hub 网址"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              textContentType="URL"
              returnKeyType="go"
              clearButtonMode="while-editing"
              editable={!busy}
              onSubmitEditing={() => connect(input)}
            />
            <Button label={busy ? "连接中…" : "连接"} onPress={() => connect(input)} disabled={busy || !input.trim()} />
            {canScan ? <Button label="扫码连接" variant="secondary" onPress={() => setScanning(true)} disabled={busy} /> : null}
          </View>
        )}
        {error ? (
          <Text accessibilityRole="alert" style={{ marginTop: 18, color: theme.danger, fontSize: 14, lineHeight: 21, fontFamily: fonts.body }}>
            {error}
          </Text>
        ) : null}
        <View style={{ flex: 1 }} />
        {step || current ? null : <LinkButton label="电脑上还没装 Navi" onPress={() => void Linking.openURL(INSTALL_URL)} />}
      </ScrollView>
      {scanning ? (
        <QrScanner
          onClose={() => setScanning(false)}
          onScan={(text) => {
            setScanning(false);
            if (/^https?:\/\//i.test(text) && readAddress(text)) connect(text);
            else setError("这不是 Navi 的二维码");
          }}
        />
      ) : null}
    </KeyboardAvoidingView>
  );
}
