// 连接页问清地址之后的两步：填 key，或者等电脑那边点「允许」。
import { useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import type { PairTicket } from "@navi/shared/multiuser";
import { hostLabel } from "@/lib/address";
import { sendsInClear, type KeyAsk } from "@/lib/connect";
import { fonts, useTheme } from "@/lib/theme";
import { Button, Input, LinkButton } from "@/components/ui";

const KEY_STEP: Record<KeyAsk, { title: string; where: string }> = {
  hub: { title: "填你在 Hub 上的 key", where: "用浏览器登录 Hub，在「设置 → 我的账号 → 我的 key」里拿。" },
  user: { title: "填你的 key", where: "在电脑上打开 Navi，在「设置 → 我的 key」里拿。" },
  access: { title: "填访问密钥", where: "在电脑上打开 Navi，在「设置 → 默认规则 → 远程访问」里拿。" },
};

function StepHead({ title, url }: { title: string; url: string }) {
  const theme = useTheme();
  return (
    <View style={{ gap: 6 }}>
      <Text accessibilityRole="header" style={{ color: theme.ink, fontSize: 24, lineHeight: 32, fontFamily: fonts.bodySemi }}>{title}</Text>
      <Text style={{ color: theme.muted, fontSize: 14, fontFamily: fonts.body }} numberOfLines={1}>{hostLabel(url)}</Text>
      {sendsInClear(url) ? (
        <Text accessibilityRole="alert" style={{ color: theme.warn, fontSize: 13, lineHeight: 19, fontFamily: fonts.body }}>
          这个地址在公网上又没有加密，凭证和任务内容会明文传过去。换成 Tailscale 地址或 https 更稳妥。
        </Text>
      ) : null}
    </View>
  );
}

export function KeyStep({ url, ask, busy, onSubmit, onBack }: {
  url: string;
  ask: KeyAsk;
  busy: boolean;
  onSubmit: (key: string) => void;
  onBack: () => void;
}) {
  const theme = useTheme();
  const [key, setKey] = useState("");
  const { title, where } = KEY_STEP[ask];
  const ready = !!key.trim() && !busy;
  const submit = () => { if (ready) onSubmit(key.trim()); };
  return (
    <View style={{ gap: 18 }}>
      <StepHead title={title} url={url} />
      <Input
        value={key}
        onChangeText={setKey}
        accessibilityLabel={title}
        placeholder="navi_…"
        autoCapitalize="none"
        autoCorrect={false}
        autoFocus
        secureTextEntry
        returnKeyType="go"
        onSubmitEditing={submit}
      />
      <Text style={{ color: theme.muted, fontSize: 13, lineHeight: 19, fontFamily: fonts.body }}>{where}</Text>
      <Button label={busy ? "连接中…" : "连接"} onPress={submit} disabled={!ready} />
      <LinkButton label="返回" onPress={onBack} />
    </View>
  );
}

export function PairStep({ url, ticket, onKey, onBack }: { url: string; ticket: PairTicket; onKey: () => void; onBack: () => void }) {
  const theme = useTheme();
  return (
    <View style={{ gap: 28 }}>
      <StepHead title="在电脑上点「允许」" url={url} />
      <Text
        accessibilityLabel={`配对码 ${ticket.code}`}
        style={{
          color: theme.ink,
          fontSize: 56,
          lineHeight: 68,
          // 最后一位后面也有一份字距，挪回来才真的居中。
          letterSpacing: 12,
          marginRight: -12,
          textAlign: "center",
          fontVariant: ["tabular-nums"],
          fontFamily: fonts.bodySemi,
        }}
      >
        {ticket.code}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 }}>
        <ActivityIndicator size="small" color={theme.faint} />
        <Text style={{ color: theme.muted, fontSize: 14, fontFamily: fonts.body }}>电脑上会显示同样的数字</Text>
      </View>
      <View style={{ gap: 4 }}>
        <LinkButton label="改用访问密钥" onPress={onKey} />
        <LinkButton label="返回" onPress={onBack} />
      </View>
    </View>
  );
}
