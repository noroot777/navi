// 「大家在哪干活」能不能这样改（docs/hub.md 2.4）。口径同 setInstanceMode：只许往前、不许把数据
// 丢在半路。写入在 hub/init.ts，这里只有判据 —— 纯函数，回归测试逐条钉（test:hub-accounts）。
import type { InstanceMode, Workplace } from "@navi/shared";

export type WorkplaceTransitionFrom = {
  mode: InstanceMode | "";
  workplace: Workplace;
  /** 库里的项目数（含归档的）。 */
  projects: number;
  /** 登录得进来的管理员数（store.ts `canSignIn`）。0 = 首次设置崩在了半路，允许补做。 */
  loginableAdmins: number;
  /** 桌面版 / 本机自用开关（local-only.ts）的拒绝原话；不是这两种时为 null。 */
  singleOnlyRefusal: string | null;
};

const RESCUE = "加人用 navi hub invite，管理员丢了密钥用 navi hub reset-admin";

/** 回 null = 可以改；否则回一句能原样打给人看的拒绝原因。 */
export function workplaceTransitionRefusal(from: WorkplaceTransitionFrom, to: Workplace): string | null {
  if (from.singleOnlyRefusal) return from.singleOnlyRefusal;
  if (from.mode === "") return null;
  if (from.mode === "single") {
    return to === "local"
      ? "这是自用实例，不能改成 Hub：里面有机主的项目和任务，改成 Hub 后它们没人能访问"
      : "这是自用实例：转多人请在网页的「设置 → 实例模式」里转，那条路会把现有数据归到管理员名下";
  }
  if (from.workplace === "local") {
    if (to === "server") return "这台已经是 Hub 了，第一期不能改回「在这台服务器上干活」";
    return from.loginableAdmins > 0 ? `这台已经是 Hub 了。${RESCUE}` : null;
  }
  // 多人、在服务器上干活
  if (to === "server") return from.loginableAdmins > 0 ? `这台已经是多人模式了。${RESCUE}` : null;
  if (from.projects > 0) {
    return `库里有 ${from.projects} 个项目，不能改成 Hub：Hub 不再提供这台机器上的项目，它们会变成没人能访问的孤儿。`
      + "要改就另起一份空的数据目录（NAVI_DATA_DIR）做 Hub";
  }
  return null;
}
