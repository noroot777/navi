import type { HandoffTarget } from "./handoff.ts";
import type { RetroMode } from "./retro.ts";
import type { AcceptClean } from "./workflow.ts";

/**
 * 输入框里「哪一下算发送」。
 *  · `enter`     回车直接发，Shift+回车换行（出厂默认）
 *  · `mod-enter` ⌘/Ctrl+回车才发，回车只换行
 *
 * 前端的单点实现在 `web/src/lib/sendKey.ts`：发送判据和提示文案都从那里取，
 * 每个输入框自己写一遍 `metaKey || ctrlKey` 的话，改了这一档必有几个框跟不上。
 */
/** 多人模式下大家在哪干活，见 `AppSettings.workplace`。 */
export type Workplace = "server" | "local";

export const COMPOSER_SEND_KEYS = ["enter", "mod-enter"] as const;
export type ComposerSendKey = (typeof COMPOSER_SEND_KEYS)[number];

/**
 * 界面配色。`system` 跟随操作系统的深浅色(出厂默认,和手机端一致),另外两档钉死。
 *
 * 前端的单点实现在 `web/src/lib/theme.ts`:它把这一档解析成页面根上的
 * `data-theme="light|dark"`,全站颜色都从 `web/src/styles/global.css` 的变量取。
 */
export const COLOR_THEMES = ["system", "light", "dark"] as const;
export type ColorTheme = (typeof COLOR_THEMES)[number];

/**
 * 侧栏怎么摆(docs/bots.md §7)。`rail` = 最左一条窄栏选「在看谁」、右边侧栏只属于它(出厂默认);
 * `single` = 一整栏：上面 Bot、下面全部项目各一组。前端的单点实现在 `web/src/lib/sidebarLayout.ts`。
 */
export const SIDEBAR_LAYOUTS = ["rail", "single"] as const;
export type SidebarLayout = (typeof SIDEBAR_LAYOUTS)[number];

/**
 * 界面字号（正文的像素数）。全站字号按它和出厂值（DEFAULT_APP_SETTINGS.fontSize）的比例一起放大缩小，
 * 前端的单点实现在 `web/src/lib/typography.ts`。
 */
export const FONT_SIZE_MIN = 11;
export const FONT_SIZE_MAX = 18;
export const isFontSize = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= FONT_SIZE_MIN && value <= FONT_SIZE_MAX;

/**
 * 一款字体的名字；`""` = 出厂那一款。它会被套上引号写进 CSS，所以不许带引号、反斜杠和控制字符；
 * 逗号也不许：带逗号的是一串字体，整串套上引号哪一款都认不出来。
 */
export const isFontName = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 100 && value.trim() === value && !/["'\\,;{}\p{Cc}]/u.test(value);

export interface AppSettings {
  defaultWorkflowId: string;
  skillRefreshSeconds: number;
  claudeModelRefreshHours: number;
  claudeCustomModelIds: string[];
  handoffTargets: HandoffTarget[];
  handoffRequireApproval: boolean;
  handoffEncrypt: boolean;
  handoffMaxBodyMb: number;
  // 归档时连 worktree/分支一起收到什么程度（用户 2026-10-08 要求「归档也删」）。
  // 复用验收清理那三档语义与标签：all=删 worktree 和任务分支、worktree=只删
  // worktree、none=都留着（上线前的旧行为）。归档删分支前先把末端存成恢复引用，
  // 未合并的也删；worktree 不带 `--force`，有未提交改动就留着，见 task-archive-cleanup.ts。
  archiveClean: AcceptClean;
  composerSendKey: ComposerSendKey;
  colorTheme: ColorTheme;
  sidebarLayout: SidebarLayout;
  fontSize: number;
  uiFont: string;
  codeFont: string;
  /**
   * 项目切换下拉里的先后（拖动排出来的），项目 id 按顺序排。个人面的键：每个人按自己的习惯排，
   * 互不影响。没出现在这里的项目（新建的、排序之后才看得见的）接在后面，保持创建先后。
   * 服务端 `GET /projects` 按它排好再下发（server/src/project-order.ts），各端不再自己排。
   */
  projectOrder: string[];
  instanceMode: "" | "single" | "multi";
  rootDir: string;
  sharedHostCli: boolean;
  /**
   * 多人模式下大家在哪干活（docs/hub.md 2.1）：`server` = 在这台机器上（现有的多人模式），
   * `local` = 在各自电脑上、这台只当入口（Hub）。只在 `instanceMode === "multi"` 时有意义。
   * 和 `instanceMode` 一样对 PATCH 恒拒，只由 `navi hub init` 写（server/src/hub/init.ts）。
   */
  workplace: Workplace;
  /** Hub 的公网地址（`https://navi.example.com`，只到 origin），`navi hub init --public-url` 写。 */
  hubPublicUrl: string;
  /**
   * Hub 从哪儿下载官方前端产物（docs/hub.md 5.3）：`<前缀>/v<版本>/navi-web-<版本>.tar.gz`。`""` = 用缺省的
   * GitHub Release 地址；国内服务器连 GitHub 不稳时改成镜像。只在 Hub 上有意义，对 PATCH /settings 恒拒，
   * 走 Hub 自己的 `/api/hub/settings` 或 `navi hub set web-download-base`（server/src/hub/settings.ts）。
   */
  hubWebDownloadBase: string;
  /**
   * Hub 的预览域名（`https://preview.navi.example.com`，只到 origin，docs/hub.md 第 13 节）。`""` = 没配，经 Hub 不提供
   * 预览。只在 Hub 上有意义，对 PATCH /settings 恒拒，走 `/api/hub/settings` 或 `navi hub set preview-url`。
   */
  hubPreviewUrl: string;
  /**
   * 首启向导走完(或被跳过)的那一刻,ISO 时间串;`""` = 还没走完。
   *
   * 个人面的键(PERSONAL_SETTING_KEYS):多人模式下供应商与执行器都是一人一套,
   * 新来的人同样要被领着配一遍,所以这个标志也得一人一份。
   *
   * **它只是「用户已经表过态」的凭据,不是判据本身** —— 判据在
   * `server/src/onboarding.ts`:已经有执行器或项目的实例一律算走过,否则这一版
   * 升上去会给每台老实例糊一屏欢迎页。
   */
  onboardedAt: string;
  /**
   * 「工作回顾」后台整理用哪个执行器（server/src/retro/model.ts）。三件套之一：界面用
   * ExecutorPickerField 选，服务端按 resolveExecutorFor 解析。`""` = 没选，跟随 claude 的默认执行器；
   * 选中的那条后来被删了也一样降级。实例面的键：整理是这台 navi 自己在后台做的，不属于哪个人。
   */
  retroExecutorId: string;
  /** 覆盖那个执行器的模型；`""` = 跟随执行器。 */
  retroModel: string;
  /** 覆盖那个执行器的思考强度；`""` = 跟随执行器。 */
  retroReasoningEffort: string;
  /** 后台整理开到哪一档（RETRO_MODES，见 retro.ts）。实例面的键，同 retroExecutorId。 */
  retroMode: RetroMode;
}

export const DEFAULT_APP_SETTINGS: Readonly<AppSettings> = Object.freeze({
  defaultWorkflowId: "",
  skillRefreshSeconds: 3600,
  claudeModelRefreshHours: 6,
  claudeCustomModelIds: [],
  handoffTargets: [],
  handoffRequireApproval: true,
  handoffEncrypt: true,
  handoffMaxBodyMb: 512,
  archiveClean: "all",
  composerSendKey: "enter",
  colorTheme: "system",
  sidebarLayout: "rail",
  fontSize: 13,
  uiFont: "",
  codeFont: "",
  projectOrder: [],
  instanceMode: "",
  rootDir: "",
  sharedHostCli: false,
  workplace: "server",
  hubPublicUrl: "",
  hubWebDownloadBase: "",
  hubPreviewUrl: "",
  onboardedAt: "",
  retroExecutorId: "",
  retroModel: "",
  retroReasoningEffort: "",
  retroMode: "all",
});
