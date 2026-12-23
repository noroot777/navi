import { useViaHub } from "../auth/authContext.ts";

/**
 * 在那台电脑屏幕上打开东西的入口（打开方式、在文件夹中查看、用 IDE 打开、在文件管理器中打开）此刻用不了的原因；
 * 用得了就是 null。经 Hub 打开时人不在那台电脑前：键照样摆着但置灰，点了说这一句，不去问服务端（那边一律拒）。
 */
export function useOnComputerOnly(): string | null {
  return useViaHub() ? "经 Hub 打开时用不了，要在那台电脑上点" : null;
}
