// 设置页有哪几节、各自叫什么、URL 里怎么写。
//
// 单独拆出来是因为**认路的人不止设置页自己**：报错文案里那句「设置 → 项目设置 → 预览」
// 要能点着跳过去（SettingsPathText.tsx），而那颗链接只需要一份「名字 → 节」的对照表，
// 不该为此把整页设置面板都拖进自己的模块图。图标仍留在 SettingsPage —— 那是渲染的事。
export type SettingsSection =
  | "project"
  | "members"
  | "groups"
  | "archive"
  | "providers"
  | "executors"
  // 起手式库：已停止新建起手式任务，导航里不再有它，只剩老链接（?settings=workflows）还开得到。
  | "workflows"
  | "reviewers"
  | "cli-env"
  | "config"
  | "users"
  | "account"
  | "defaults"
  | "shortcuts"
  | "desktop-app"
  | "about"
  | "feishu"
  | "hub"
  | "runtime-log";

// `requires` 决定这一节**在导航里显不显示**,不决定它存不存在 —— 两者分开的原因见
// 下面 parseSettingsSection 的注释。判据:
//  · "multi"         工作台那台实例是多人模式才有意义(自用模式下这一节的内容是空话;经 Hub 打开时本机是自用的)
//  · "account"       有账号:多人模式,或者经 Hub 登录(账号在 Hub 上)
//  · "accountAdmin"  还得是账号那一层的管理员(藏起来只是省事,真正的闸在后端)
//  · "admin"         自用模式,或者多人模式下的实例管理员(整台实例的事,不是某个人的)
//  · "desktop"       页面装在 mac / Windows 的桌面壳里(浏览器里打开的没有壳可管)
//  · "hubLocal"      在本机直接打开(不经 Hub),而且是自用的、或多人下的管理员(绑 Hub 是这台电脑自己的事)
export type NavGate = "multi" | "account" | "accountAdmin" | "admin" | "desktop" | "hubLocal";
export type NavItem = { id: SettingsSection; label: string; requires?: NavGate };

export const PROJECT_NAV: readonly NavItem[] = [
  { id: "project", label: "项目设置" },
  { id: "members", label: "成员", requires: "multi" },
  { id: "groups", label: "分组" },
  { id: "archive", label: "已归档" },
];

// 默认规则排第一：不在某个项目里点进设置（Bot、任务模式）时落在它上面（SYSTEM_HOME）。
export const SYSTEM_NAV: readonly NavItem[] = [
  { id: "defaults", label: "默认规则" },
  { id: "providers", label: "供应商" },
  { id: "executors", label: "执行器" },
  { id: "reviewers", label: "审查者" },
  { id: "cli-env", label: "个人 CLI 环境", requires: "multi" },
  // 不挂 requires：多人模式下每个人也要来这里绑自己的飞书，凭证/推送那几张卡由面板按
  // 服务端回的 canManage 自己收成只读。
  { id: "feishu", label: "飞书" },
  { id: "config", label: "配置搬家" },
  { id: "hub", label: "Hub", requires: "hubLocal" },
  { id: "users", label: "用户", requires: "accountAdmin" },
  { id: "account", label: "我的账号", requires: "account" },
  { id: "shortcuts", label: "快捷键" },
  { id: "desktop-app", label: "桌面应用", requires: "desktop" },
  { id: "runtime-log", label: "运行日志", requires: "admin" },
  { id: "about", label: "关于与更新", requires: "desktop" },
];

// 两份清单都从**完整**的 NAV 推,不受 requires 影响:URL 里带着 `?settings=users`
// 的链接在权限不够时该走「渲染时的空态」,而不是被 parse 判成非法后静默弹回默认节
// —— 那样看着就像「链接坏了」。
export const PROJECT_SECTIONS: SettingsSection[] = PROJECT_NAV.map((item) => item.id);
export const SYSTEM_SECTIONS: SettingsSection[] = SYSTEM_NAV.map((item) => item.id);

/** 设置页的正门落在哪：在项目里点进来是项目设置，在 Bot 里（没有项目可言）或任务模式里是系统设置的第一节。 */
export const SYSTEM_HOME: SettingsSection = SYSTEM_NAV[0]!.id;
export function settingsHome(from: "project" | "bot" | "tasks"): SettingsSection {
  return from === "project" ? "project" : SYSTEM_HOME;
}

/** 这一节要不要先有项目？要就返回它在导航里的名字（给拦下它的地方当提示词），不要就返回 null。 */
export function projectSectionLabel(section: SettingsSection): string | null {
  return PROJECT_NAV.find((item) => item.id === section)?.label ?? null;
}

export function parseSettingsSection(value: string | null): SettingsSection | null {
  if (value === "agents") return "executors";
  const section = value as SettingsSection;
  return PROJECT_SECTIONS.includes(section) || SYSTEM_SECTIONS.includes(section) ? section : null;
}

/** 按导航上写着的名字反查是哪一节 —— 文案里的「设置 → X」就是照着它认路的。 */
export function settingsSectionByLabel(label: string): SettingsSection | null {
  const wanted = label.trim();
  return [...PROJECT_NAV, ...SYSTEM_NAV].find((item) => item.label === wanted)?.id ?? null;
}

/**
 * 一节里面还能再往下指的落点：文案写「项目设置 → 预览」时，跳过去要停在预览那张卡上，
 * 而不是把人扔在页首让他自己找。
 *
 * 键是**文案里那个词**，值是页面上 `data-settings-anchor` 的取值；没登记的第三段就只
 * 开到那一节为止（不猜、也不报错）。
 */
export const SECTION_ANCHORS: Partial<Record<SettingsSection, Record<string, string>>> = {
  // 「预览命令」是这张卡的旧名字，存量文案里还有（改成「自定义脚本 / 选择服务」之前的说法）。
  project: { 预览: "preview", 预览命令: "preview", 工作目录: "worktree", 常用命令: "commands" },
  defaults: { 输入框: "send-key", 发送键: "send-key", 外观: "appearance", 深浅色: "appearance", 字号: "appearance", 字体: "appearance", 通知: "system-notify", 系统通知: "system-notify", 远程访问: "remote-access", 工作回顾: "retro", 回顾: "retro" },
  // 服务端报错里写「设置 → 飞书 → 绑定」这类路径时，点一下就停在那张卡上。
  feishu: { 连接: "feishu-connection", 绑定: "feishu-binding", 推送: "feishu-push" },
};
