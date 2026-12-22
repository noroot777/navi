import { useEffect, useState, useSyncExternalStore } from "react";
import type { HubBindCode, HubMachineView } from "@navi/shared/hub";
import { useAuth } from "../auth/authContext.ts";
import { CopyButton } from "../components/CopyButton.tsx";
import { Button } from "../components/ui.tsx";
import { hubMachine, openMachine } from "../lib/hubMachine.ts";
import type { Notify } from "../lib/notify.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { HubBoundMachines } from "./HubBoundMachines.tsx";
import { hubAccountApi } from "./hubApi.ts";
import { forgetHubMachine, hubMachines, reloadHubMachines, subscribeHubMachines } from "./hubMachines.ts";
import { refreshHubPresence } from "./hubPresence.ts";
import { shortWhen } from "./hubVersion.ts";
import { HUB_ACCOUNT_PAGE } from "./machineLeave.ts";
import { machineLabel } from "./machineNames.ts";
import "./hub.css";

const POLL_MS = 3_000;
/** 不在等绑定时，隔这么久刷新一次「在线 / 上次在线」。 */
const REFRESH_MS = 15_000;

/** 哪一次绑定：同一台重新绑一次，时间不同就是另一次。 */
const bindingKey = (row: HubMachineView) => `${row.fingerprint}@${row.boundAt}`;

/** Hub 自己的那几页（`/hub`、还没绑本机时的 `/`）不是哪一台的工作台。 */
const watchingMachine = () => (/^\/hub\/?$/.test(window.location.pathname) ? null : hubMachine);

/**
 * Hub 上「我的账号 → 绑定本机」（docs/hub.md 6.1、6.7）：名下的电脑一台一行，能打开、能解绑；拿一次性绑定码再绑一台。
 *
 * 拿了码之后每 3 秒看一眼：自己电脑上那边一绑成（多出一次拿码前没有的绑定）就收码。绑的是头一台时整页打开它，绑码
 * 那会儿等的就是这个；名下本来就有别的，只多出一行，手上正看着的不动。整页打开而不是重问身份就地换成工作台：手上
 * 这份页面代码是 Hub 自带的，Hub 给那台电脑发的是它自己那一份（docs/hub.md 5.2）。
 *
 * 列表和在线状态读 hubMachines 那一份，跟左下角的切换、页顶那一句是同一份；卡片挂着时每 15 秒叫它刷新一次。
 */
export function HubBindCard({ notify }: { notify: Notify }) {
  const { state } = useAuth();
  const { machines, error } = useSyncExternalStore(subscribeHubMachines, hubMachines);
  const [code, setCode] = useState<{ code: HubBindCode; before: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<HubMachineView | null>(null);

  // 不在等绑定时 15 秒一次（连同在线状态），在等时 3 秒一次。
  useEffect(() => {
    const timer = window.setInterval(() => {
      reloadHubMachines();
      if (!code) refreshHubPresence();
    }, code ? POLL_MS : REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [code]);

  // 码过期就收。
  useEffect(() => {
    if (!code) return undefined;
    const expire = window.setTimeout(() => setCode(null), Math.max(0, Date.parse(code.code.expiresAt) - Date.now()));
    return () => window.clearTimeout(expire);
  }, [code]);

  // 等着那边绑：读到拿码前没有的那次绑定就收码。
  useEffect(() => {
    const added = code && machines?.find((row) => !code.before.includes(bindingKey(row)));
    if (!added) return;
    setCode(null);
    const label = machineLabel(added, machines ?? []);
    if (code.before.length) {
      notify(`已绑定「${label}」`);
      return;
    }
    notify(`已绑定「${label}」，正在打开它`);
    window.setTimeout(() => openMachine(added.id), 800);
  }, [code, machines, notify]);

  if (!state.user) return null;
  if (machines === null) {
    return error ? (
      <section className="settings-section">
        <h2>绑定本机</h2>
        <div className="settings-card">
          <div className="settings-row">
            <div><b>读不出绑定</b><small className="hub-error">{error}</small></div>
            <Button variant="secondary" onClick={reloadHubMachines}>重试</Button>
          </div>
        </div>
      </section>
    ) : null;
  }

  const mint = async () => {
    setBusy(true);
    try {
      setCode({ code: await hubAccountApi.mintBindCode(), before: machines.map(bindingKey) });
    } catch (error) {
      notify(error instanceof Error ? error.message : "没拿到绑定码");
    } finally {
      setBusy(false);
    }
  };

  const unbind = async (machine: HubMachineView) => {
    const label = machineLabel(machine, machines);
    setConfirming(null);
    setBusy(true);
    try {
      await hubAccountApi.unbind(machine.fingerprint);
      forgetHubMachine(machine.fingerprint);
      notify(`已解绑「${label}」`);
      // 解的是这一页自己这台：这个网址用不了了，换到剩下的那些；解别的只少一行。
      if (machine.id === hubMachine) {
        window.setTimeout(() => (watchingMachine() ? openMachine(null) : window.location.assign(HUB_ACCOUNT_PAGE)), 800);
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : "解绑失败");
      reloadHubMachines();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-section">
      <h2>绑定本机</h2>
      <div className="settings-card">
        <HubBoundMachines machines={machines} watching={watchingMachine()} busy={busy} onUnbind={setConfirming} />
        <div className="settings-row">
          <div>
            <b>{machines.length ? "再绑一台电脑" : "还没绑定本机"}</b>
            <small>
              在自己电脑上的 Navi 里打开 设置 → Hub，填这台 Hub 的地址 <code>{window.location.origin}</code> 和绑定码。
              {machines.length ? null : "绑好后在这里登录，用的就是那台电脑上的 Navi。"}
            </small>
          </div>
          {!code && <Button variant={machines.length ? "secondary" : "primary"} disabled={busy} onClick={() => void mint()}>获取绑定码</Button>}
        </div>
        {code ? (
          <div className="settings-row hub-bind-code">
            <div>
              <b className="hub-bind-code__value">{code.code.code}</b>
              <small>{shortWhen(code.code.expiresAt)?.slice(6) ?? ""} 前有效，用一次就作废；再拿一个，这个作废。正在等那边绑定…</small>
            </div>
            <CopyButton value={code.code.code} label="复制" />
          </div>
        ) : null}
      </div>
      {confirming && (
        <ConfirmDialog
          title={`解绑「${machineLabel(confirming, machines)}」`}
          message="它上面的 Navi 会当场断开，之后在这里登录就用不到它了。那台电脑上的任务和代码都还在。"
          confirmLabel="解绑"
          danger
          busy={busy}
          onConfirm={() => void unbind(confirming)}
          onClose={() => setConfirming(null)}
        />
      )}
    </section>
  );
}
