import { useEffect, useState, useSyncExternalStore } from "react";
import type { HubBindCode, HubBindCodeState, HubMachineView } from "@navi/shared/hub";
import { useAuth } from "../auth/authContext.ts";
import { CopyButton } from "../components/CopyButton.tsx";
import { Button } from "../components/ui.tsx";
import { coalescedReader } from "../lib/coalescedReader.ts";
import { hubMachine } from "../lib/hubMachine.ts";
import type { Notify } from "../lib/notify.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { HubBoundMachines } from "./HubBoundMachines.tsx";
import { hubAccountApi } from "./hubApi.ts";
import { adoptHubMachine, forgetHubMachine, hubMachines, reloadHubMachines, subscribeHubMachines } from "./hubMachines.ts";
import { refreshHubPresence } from "./hubPresence.ts";
import { shortWhen } from "./hubVersion.ts";
import { leaveTo, machineHome } from "./machineLeave.ts";
import { machineLabel } from "./machineNames.ts";
import "./hub.css";

const POLL_MS = 3_000;
/** 不在等绑定时，隔这么久刷新一次「在线 / 上次在线」。 */
const REFRESH_MS = 15_000;
/** 比上面两个间隔都长：慢到错过一次的答复照样采用（coalescedReader）。 */
const READ_TIMEOUT_MS = 45_000;

/** Hub 自己的那几页（`/hub`、还没绑本机时的 `/`）不是哪一台的工作台。 */
const watchingMachine = () => (/^\/hub\/?$/.test(window.location.pathname) ? null : hubMachine);

/**
 * Hub 上「我的账号 → 绑定本机」（docs/hub.md 6.1、6.7）：名下的电脑一台一行，能改名、能打开、能解绑；拿一次性绑定码再绑一台。
 *
 * 拿了码之后每 3 秒问一次 Hub「这个码绑成了没有」，绑成了就收码；名单里多出来的一台可能是别处刚绑的，不拿它当这个码
 * 的结果。绑的是头一台时整页打开它，绑码那会儿等的就是这个；名下本来就有别的，只多出一行，手上正看着的不动。整页打开
 * 而不是重问身份就地换成工作台：手上这份页面代码是 Hub 自带的，Hub 给那台电脑发的是它自己那一份（docs/hub.md 5.2）。
 *
 * 解绑一律留在这一页，正看着的那台也一样：没存的东西还在眼前，去处由页顶那一句给（HubNotice）。
 *
 * 列表和在线状态读 hubMachines 那一份，跟左下角的切换、页顶那一句是同一份；卡片挂着时每 15 秒叫它刷新一次。
 */
export function HubBindCard({ notify }: { notify: Notify }) {
  const { state } = useAuth();
  const { machines, error } = useSyncExternalStore(subscribeHubMachines, hubMachines);
  const [code, setCode] = useState<{ code: HubBindCode; first: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<HubMachineView | null>(null);
  const [opening, setOpening] = useState<{ id: string; label: string } | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => {
      reloadHubMachines();
      refreshHubPresence();
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, []);

  // 码过期就收。
  useEffect(() => {
    if (!code) return undefined;
    const expire = window.setTimeout(() => setCode(null), Math.max(0, Date.parse(code.code.expiresAt) - Date.now()));
    return () => window.clearTimeout(expire);
  }, [code]);

  // 等着那边绑。绑成了连名单一起读：是不是头一台按此刻的名单算，手上那份可能是旧的。
  useEffect(() => {
    const codeId = code?.code.id;
    if (!codeId) return undefined;
    const settle = (result: HubBindCodeState, rows: HubMachineView[]) => {
      if (result.state === "waiting") return;
      setCode(null);
      reloadHubMachines();
      if (result.state === "void") {
        notify("这个绑定码作废了，要绑再拿一个");
        return;
      }
      refreshHubPresence();
      const label = machineLabel(result.machine, rows);
      // 两次读之间那台又被解绑、换绑了别的：名单里剩的不是它，就不去开。
      const open = code.first && rows.length === 1 && rows[0]!.id === result.machine.id && result.machine.id !== watchingMachine();
      notify(`已绑定「${label}」${open ? "，正在打开它" : ""}`);
      if (open) setOpening({ id: result.machine.id, label });
    };
    const reader = coalescedReader(async () => {
      const result = await hubAccountApi.bindCodeState(codeId);
      return { result, rows: result.state === "bound" ? await hubAccountApi.machines() : [] };
    }, ({ result, rows }) => settle(result, rows), { timeoutMs: READ_TIMEOUT_MS });
    const timer = window.setInterval(reader.reload, POLL_MS);
    return () => {
      window.clearInterval(timer);
      reader.close();
    };
  }, [code, notify]);

  // 让那句「正在打开它」看得见再走；这一会儿里离开了这张卡就不走了。
  useEffect(() => {
    if (!opening) return undefined;
    const timer = window.setTimeout(() => {
      setOpening(null);
      leaveTo(machineHome(opening.id), opening.label);
    }, 800);
    return () => window.clearTimeout(timer);
  }, [opening]);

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
      setCode({ code: await hubAccountApi.mintBindCode(), first: !machines.length });
    } catch (error) {
      notify(error instanceof Error ? error.message : "没拿到绑定码");
    } finally {
      setBusy(false);
    }
  };

  const rename = async (machine: HubMachineView, name: string) => {
    try {
      adoptHubMachine(await hubAccountApi.rename(machine.fingerprint, name));
      return true;
    } catch (error) {
      notify(error instanceof Error ? error.message : "没改成");
      reloadHubMachines();
      return false;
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
      // 解的是这一页自己这台：当场去问，页顶马上说它解绑了、还能去哪。
      if (machine.id === hubMachine) refreshHubPresence();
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
        <HubBoundMachines machines={machines} watching={watchingMachine()} busy={busy} onRename={rename} onUnbind={setConfirming} />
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
