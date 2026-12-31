import { useState, useSyncExternalStore } from "react";
import { ArrowLeft, UserCircle, UsersThree } from "@phosphor-icons/react";
import { useAuth } from "../auth/authContext.ts";
import { hubMachine, pageUrl } from "../lib/hubMachine.ts";
import { AccountSettings } from "../settings/AccountSettings.tsx";
import { UsersSettings } from "../settings/UsersSettings.tsx";
import { useToast, WorkspaceToast } from "../workspace/WorkspaceToast.tsx";
import { HubProgramCard } from "./HubProgramCard.tsx";
import { HubPushCard } from "./HubPushCard.tsx";
import { hubMachines, subscribeHubMachines } from "./hubMachines.ts";
import { ANY_MACHINE_PAGE } from "./machineLeave.ts";
import { MachineLeaveDialog } from "./MachineLeaveDialog.tsx";
import "./hub.css";

type Section = "account" | "users";

/**
 * Hub 自己的那几页（docs/hub.md 6.1）：登录之后、还没绑本机时看到的就是它；绑了之后从 `/hub` 进来（本机不在线时
 * 再绑一台、解绑都在这里做，离线页上有一条链接过来）。只有账号这一摊：我的账号（头一张就是「绑定本机」，管理员
 * 还有手机通知和更新 Hub 程序两张）、用户（管理员）。版式照设置页，内容就是设置页那两节 —— 它们在 Hub 上本来就按「没有目录和 Git」画，经 Hub 打开的
 * 本机页面里设置 → 我的账号 / 用户也是这两节。
 */
export function HubHome() {
  const { state } = useAuth();
  const admin = state.user?.role === "admin";
  const { machines } = useSyncExternalStore(subscribeHubMachines, hubMachines);
  // 在这一页上解绑过：以名单为准。解掉的就是网址里那台时，回去不能再指着它。
  const bound = machines ? machines.length > 0 : !!state.hub?.bound;
  const gone = !!machines && !machines.some((machine) => machine.id === hubMachine);
  const [section, setSection] = useState<Section>("account");
  const { toasts, notify, dismiss } = useToast();
  const items: { id: Section; label: string; icon: typeof UserCircle }[] = [
    { id: "account", label: "我的账号", icon: UserCircle },
    ...(admin ? [{ id: "users" as const, label: "用户", icon: UsersThree }] : []),
  ];

  return (
    <div className="settings-shell hub-home">
      <aside className="settings-sidebar">
        {bound && (
          <a className="settings-back" href={gone ? ANY_MACHINE_PAGE : pageUrl("/")}>
            <ArrowLeft size={14} weight="bold" aria-hidden="true" />
            回到我的 Navi
          </a>
        )}
        <nav aria-label="Hub 导航">
          <div className="settings-nav-group">
            <span className="settings-nav-label">{new URL(window.location.href).host}</span>
            {items.map(({ id, label, icon: Icon }) => (
              <button key={id} className="ui-selectable" type="button" aria-selected={section === id} onClick={() => setSection(id)}>
                <Icon size={15} aria-hidden="true" />
                {label}
              </button>
            ))}
          </div>
        </nav>
      </aside>
      <main className="settings-main" data-swipe-area>
        <div className="settings-content">
          {section === "account" && <AccountSettings notify={notify} hubAdmin={admin && <><HubPushCard notify={notify} /><HubProgramCard notify={notify} /></>} />}
          {section === "users" && admin && <UsersSettings notify={notify} onAccount={() => setSection("account")} />}
        </div>
      </main>
      <MachineLeaveDialog />
      <WorkspaceToast toasts={toasts} onDismiss={dismiss} />
    </div>
  );
}
