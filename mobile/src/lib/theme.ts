// 颜色和字与电脑上的界面是同一套（web/src/index.css）：中性灰的底，实心键用墨色，彩色只用来说状态。
// 跟随系统深浅色（app.json `userInterfaceStyle: "automatic"`），切换时用到 useTheme() 的地方自己重画。
import { Platform, useColorScheme } from "react-native";

export type Theme = {
  bg: string;
  panel: string;
  raised: string;
  overlay: string;
  line: string;
  line2: string;
  selected: string;
  ink: string;
  muted: string;
  faint: string;
  /** 实心键、选中、链接：墨色，不是彩色。 */
  accent: string;
  accentFg: string;
  danger: string;
  ok: string;
  warn: string;
  run: string;
  violet: string;
  /** 做完了、还等着你验收。 */
  unaccepted: string;
};

export const darkTheme: Theme = {
  bg: "#1A1A1D",
  panel: "#202023",
  raised: "#262729",
  overlay: "#2C2C2F",
  line: "#313134",
  line2: "#3D3D41",
  selected: "#323237",
  ink: "#E8E8EA",
  muted: "#A2A3A8",
  faint: "#717277",
  accent: "#F0F0F1",
  accentFg: "#1A1A1D",
  danger: "#EF6B7B",
  ok: "#3FBA8C",
  warn: "#DEA43C",
  run: "#7480E0",
  violet: "#A48CE6",
  unaccepted: "#A0A6C5",
};

export const lightTheme: Theme = {
  bg: "#F9F9FA",
  panel: "#FFFFFF",
  raised: "#F1F1F2",
  overlay: "#EAEAEB",
  line: "#E4E4E4",
  line2: "#D8D8D8",
  selected: "#E1E1E2",
  ink: "#1B1B1B",
  muted: "#5C5C5E",
  faint: "#8E8F92",
  accent: "#1B1B1B",
  accentFg: "#FFFFFF",
  danger: "#D93D4C",
  ok: "#168466",
  warn: "#B57B00",
  run: "#5E6AD2",
  violet: "#7657B7",
  unaccepted: "#858AA8",
};

export const radius = { sm: 6, md: 10, lg: 14, pill: 999 } as const;

// 正文和标题都是 Inter，只有三档字重；等宽只给代码、命令和路径。Inter 由 _layout 载入，名字要和包里导出的一致。
export const fonts = {
  body: "Inter_400Regular",
  bodyMed: "Inter_500Medium",
  bodySemi: "Inter_600SemiBold",
  code: Platform.select({ ios: "Menlo", default: "monospace" }),
} as const;

export function useTheme(): Theme {
  return useColorScheme() === "dark" ? darkTheme : lightTheme;
}
