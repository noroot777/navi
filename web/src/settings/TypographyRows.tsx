import { useMemo } from "react";
import { FONT_SIZE_MAX, FONT_SIZE_MIN, isFontName } from "@navi/shared";
import { RoundsStepper } from "../components/RoundsStepper.tsx";
import { Select, type SelectOption } from "../components/Select.tsx";
import { api } from "../lib/api.ts";
import { isFontInstalled } from "../lib/installedFonts.ts";
import { useTypography, type Typography } from "../lib/typography.ts";

// 「外观」卡里的字号和两款字体。自己读、自己存，同配色那颗开关：点下去由 settingsSync 立刻把在途的
// 选择推给 typography.ts，整页当场变；保存失败时退回服务端确认过的那一份。
//
// 下拉里只列这台设备上装了的；没列出来的在筛选框里打名字也能用。
type Font = readonly [name: string, label?: string];

const UI_FONTS: readonly Font[] = [
  ["PingFang SC", "苹方"], ["Hiragino Sans GB", "冬青黑体"], ["Microsoft YaHei UI", "微软雅黑"], ["DengXian", "等线"],
  ["Source Han Sans SC", "思源黑体"], ["Noto Sans SC"], ["Noto Sans CJK SC"], ["HarmonyOS Sans SC", "鸿蒙黑体"], ["MiSans"],
  ["Alibaba PuHuiTi 3.0", "阿里巴巴普惠体"], ["LXGW WenKai", "霞鹜文楷"], ["WenQuanYi Micro Hei", "文泉驿微米黑"],
  ["Songti SC", "宋体"], ["Source Han Serif SC", "思源宋体"], ["Kaiti SC", "楷体"],
  ["SF Pro Text"], ["Helvetica Neue"], ["Avenir Next"], ["Segoe UI"], ["Roboto"], ["Ubuntu"], ["Cantarell"],
];

const CODE_FONTS: readonly Font[] = [
  ["SF Mono"], ["Menlo"], ["Monaco"], ["Cascadia Code"], ["Cascadia Mono"], ["Consolas"], ["JetBrains Mono"], ["Fira Code"],
  ["Source Code Pro"], ["Geist Mono"], ["IBM Plex Mono"], ["Hack"], ["Iosevka"], ["Roboto Mono"], ["Ubuntu Mono"],
  ["DejaVu Sans Mono"], ["Maple Mono"], ["Maple Mono NF CN"], ["Sarasa Mono SC", "等距更纱黑体"], ["LXGW WenKai Mono", "霞鹜文楷等宽"],
];

/** 从别处抄来的常是一整串 font-family，取头一款、去掉引号。 */
const firstName = (text: string) => text.split(",")[0].replace(/["']/g, "").trim();

function FontRow({ title, fonts, value, disabled, notify, onPick }: {
  title: string;
  fonts: readonly Font[];
  value: string;
  disabled: boolean;
  notify: (message: string) => void;
  onPick: (name: string) => void;
}) {
  const installed = useMemo(() => fonts.filter(([name]) => isFontInstalled(name)), [fonts]);
  const missing = useMemo(() => value !== "" && !isFontInstalled(value), [value]);
  const options: SelectOption[] = [
    { value: "", label: "默认" },
    ...installed.map(([name, label]) => ({ value: name, label: label ?? name, detail: label && name })),
  ];
  if (!options.some((option) => option.value === value)) options.push({ value, label: value });
  const pick = (text: string) => {
    const typed = firstName(text);
    if (text !== "" && (typed === "" || !isFontName(typed))) return notify(`「${text}」不是一款字体的名字`);
    // 字体名不分大小写：手打的对上列着的那一款，就按列着的写法存，不另成一项。
    const name = fonts.find(([known]) => known.toLowerCase() === typed.toLowerCase())?.[0] ?? typed;
    if (name !== value) onPick(name);
  };
  return (
    <div className="settings-row">
      <div>
        <b>{title}</b>
        {missing && <small>这台设备上没有「{value}」，现在用的是默认字体。</small>}
      </div>
      <Select value={value} options={options} label={title} disabled={disabled} filterable allowCustom filterPlaceholder="字体名…"
        onChange={pick} />
    </div>
  );
}

export function TypographyRows({ notify, disabled }: { notify: (message: string) => void; disabled: boolean }) {
  const { fontSize, uiFont, codeFont } = useTypography();
  const save = (patch: Partial<Typography>) => {
    api.patchSettings(patch).catch((error) => notify(error instanceof Error ? error.message : "字号和字体保存失败"));
  };
  return (
    <>
      <div className="settings-row">
        <div><b>字号</b></div>
        <RoundsStepper value={fontSize} min={FONT_SIZE_MIN} max={FONT_SIZE_MAX} label="字号" disabled={disabled}
          words={{ less: "减小", more: "增大" }} onChange={(next) => save({ fontSize: next })} />
      </div>
      <FontRow title="界面字体" fonts={UI_FONTS} value={uiFont} disabled={disabled} notify={notify}
        onPick={(name) => save({ uiFont: name })} />
      <FontRow title="代码字体" fonts={CODE_FONTS} value={codeFont} disabled={disabled} notify={notify}
        onPick={(name) => save({ codeFont: name })} />
    </>
  );
}
