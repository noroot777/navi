import { useState, type ReactNode } from "react";
import { currentMachine } from "@/lib/currentMachine";
import { useStore } from "@/lib/store";
import { MachineWait } from "@/components/MachineWait";

/**
 * 任务、分组、表单这些页的外壳：里面的东西都属于某一台电脑，所以只在「知道是哪台」的时候才有这一页。
 *
 * 还不知道（刚打开 app，名下有哪几台没问回来）先不挂：里面的请求发不出去，只拉一次的那几样不会再补，写下的草稿也
 * 说不清归谁。换了连接就整页收掉（定时拉取、确认框的后续跟着停），不等它滑出屏幕 —— 退回列表由 _layout.tsx 做。
 */
export function MachinePage({ children }: { children: ReactNode }) {
  const known = useStore(() => currentMachine.known());
  const now = useStore((s) => s.generation);
  const [born] = useState(now);
  if (born !== now) return null;
  return known ? children : <MachineWait />;
}
