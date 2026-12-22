// 标签页的标题由几处各写各的那一段拼成：● 等你答复（task-detail/useWaitingTitle.ts）· 看的是哪台电脑
// （hub/useMachineTitle.ts）· Navi。两段各自来去，先后怎么交错拼出来的都是对的。
const SITE = "Navi";
const parts: { waiting: string | null; machine: string | null } = { waiting: null, machine: null };

export function setTitlePart(part: keyof typeof parts, text: string | null): void {
  parts[part] = text;
  if (typeof document !== "undefined") document.title = [parts.waiting, parts.machine, SITE].filter(Boolean).join(" · ");
}
