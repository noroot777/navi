// 九种执行状态的名字和颜色。颜色是主题里的键：深浅两套各取各的值。
import type { TaskStatus } from "@navi/shared";
import type { Theme } from "./theme";

type StatusMeta = { key: TaskStatus; label: string; color: keyof Theme };

export const STATUS_META = {
  running: { key: "running", label: "运行中", color: "run" },
  idle: { key: "idle", label: "待命", color: "faint" },
  paused: { key: "paused", label: "暂停中", color: "warn" },
  awaiting_review: { key: "awaiting_review", label: "等待审核", color: "run" },
  queued: { key: "queued", label: "排队中", color: "faint" },
  backlog: { key: "backlog", label: "待排期", color: "faint" },
  done: { key: "done", label: "完成", color: "ok" },
  failed: { key: "failed", label: "失败", color: "danger" },
  canceled: { key: "canceled", label: "已取消", color: "faint" },
} satisfies Record<TaskStatus, StatusMeta>;

// 创建任务时的「启动时机」——四种互斥:仅创建 / 立即执行 / 定时一次性 / 定时循环。
// `btn` 是该模式下底部主按钮的文案。默认 run（与 web 端一致）。
export type LaunchMode = "create" | "run" | "once" | "cron";
export const LAUNCH_MODES: { key: LaunchMode; label: string; btn: string }[] = [
  { key: "create", label: "仅创建", btn: "创建任务" },
  { key: "run", label: "立即执行", btn: "创建并执行" },
  { key: "once", label: "定时一次", btn: "创建并定时" },
  { key: "cron", label: "定时循环", btn: "创建并定时" },
];

// 手机无 hover —— cron 示例要可见地显示在输入框下方（web 端放在 input title 里）。
export const CRON_EXAMPLES = "例:0 9 * * 1-5 工作日9点 · */30 * * * * 每半小时";
