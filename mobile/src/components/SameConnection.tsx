import { useState, type ReactNode } from "react";
import { useStore } from "@/lib/store";

/**
 * 页面里的任务、分组、表单都是打开它时连着的那台电脑上的。换了连接就整页收掉（定时拉取、确认框的后续跟着停），
 * 不等它滑出屏幕 —— 退回列表由 _layout.tsx 做。
 */
export function SameConnection({ children }: { children: ReactNode }) {
  const now = useStore((s) => s.generation);
  const [born] = useState(now);
  return born === now ? children : null;
}
