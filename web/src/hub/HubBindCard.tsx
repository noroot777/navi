import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { hubMachineId, type HubBindCode, type HubBindingView } from "@navi/shared/hub";
import { useAuth } from "../auth/authContext.ts";
import { CopyButton } from "../components/CopyButton.tsx";
import { Button } from "../components/ui.tsx";
import { coalescedReader, type CoalescedReader } from "../lib/coalescedReader.ts";
import { hubMachine, openMachine } from "../lib/hubMachine.ts";
import { seenLabel } from "../lib/pairing.ts";
import type { Notify } from "../lib/notify.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { hubAccountApi } from "./hubApi.ts";
import { hubPresence, refreshHubPresence, subscribeHubPresence } from "./hubPresence.ts";
import { shortWhen } from "./hubVersion.ts";
import "./hub.css";

const POLL_MS = 3_000;
/** 不在等绑定时，隔这么久刷新一次「在线 / 上次在线」。 */
const REFRESH_MS = 15_000;
/** 一次读最多等这么久：比刷新间隔长，慢到错过一次刷新的答复照样采用（coalescedReader）。 */
const READ_TIMEOUT_MS = 45_000;

/** 哪一次绑定：同一台重新绑一次，时间不同就是另一次。 */
const bindingKey = (row: HubBindingView) => `${row.fingerprint}@${row.boundAt}`;

/**
 * Hub 上「我的账号 → 绑定本机」（docs/hub.md 6.1、6.7）：拿一次性绑定码、看绑的电脑、解绑。名下有几台时，这张卡
 * 说的是这个页面看的那一台；页面不属于哪一台时说头一台。
 *
 * 拿了码之后每 3 秒看一眼绑定列表：自己电脑上那边一绑成（多出一次拿码前没有的绑定），整页打开新绑的那台。不能只
 * 重问身份就地换成工作台：手上这份页面代码是 Hub 自带的（或者别的电脑的），Hub 给那台电脑发的是它自己那一份
 * （docs/hub.md 5.2）。解绑同理，回到 `/`，由 Hub 开剩下的那台或者它自带的那几页。
 *
 * 「在线」读 hubPresence 那一份（会随离线、重连更新），不读登录时那份身份状态；卡片挂着时每 15 秒连同绑定记录一起刷新。
 * 绑定记录的每一次读（首屏、重试、定时、等绑定时）都走同一个 coalescedReader：慢的那次照样采用、不会乱序盖掉新的；
 * 解绑做成之后作废在路上的读。
 */
export function HubBindCard({ notify }: { notify: Notify }) {
  const { state } = useAuth();
  const me = state.user;
  const presence = useSyncExternalStore(subscribeHubPresence, hubPresence);
  const [bindings, setBindings] = useState<HubBindingView[] | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [code, setCode] = useState<{ code: HubBindCode; before: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const reader = useRef<CoalescedReader | null>(null);

  // 读失败留一句原因和「重试」在卡上，不只弹一下：还没读到过时整张卡就只剩这一行。
  useEffect(() => {
    if (!me) return undefined;
    const own = coalescedReader(() => hubAccountApi.bindings().then((rows) => rows.filter((row) => row.userId === me.id), (error: unknown) => {
      setLoadError(error instanceof Error ? error.message : "读不出绑定");
      throw error;
    }), (mine) => {
      setBindings(mine);
      setLoadError(null);
    }, { timeoutMs: READ_TIMEOUT_MS });
    reader.current = own;
    own.reload();
    return () => {
      own.close();
      reader.current = null;
    };
  }, [me]);

  const reload = useCallback(() => reader.current?.reload(), []);

  // 不在等绑定时 15 秒一次（连同在线状态），在等时 3 秒一次。
  useEffect(() => {
    const timer = window.setInterval(() => {
      reload();
      if (!code) refreshHubPresence();
    }, code ? POLL_MS : REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [code, reload]);

  // 码过期就收。
  useEffect(() => {
    if (!code) return undefined;
    const expire = window.setTimeout(() => setCode(null), Math.max(0, Date.parse(code.code.expiresAt) - Date.now()));
    return () => window.clearTimeout(expire);
  }, [code]);

  // 等着那边绑：读到拿码前没有的那次绑定就收码、整页打开那台。
  useEffect(() => {
    const added = code && bindings?.find((row) => !code.before.includes(bindingKey(row)));
    if (!added) return;
    setCode(null);
    notify(`已绑定 ${added.machineName || added.shortFingerprint}，正在打开它`);
    window.setTimeout(() => openMachine(hubMachineId(added.fingerprint)), 800);
  }, [bindings, code, notify]);

  if (!me) return null;
  if (bindings === undefined) {
    return loadError ? (
      <section className="settings-section">
        <h2>绑定本机</h2>
        <div className="settings-card">
          <div className="settings-row">
            <div><b>读不出绑定</b><small className="hub-error">{loadError}</small></div>
            <Button variant="secondary" onClick={reload}>重试</Button>
          </div>
        </div>
      </section>
    ) : null;
  }

  const binding = bindings.find((row) => hubMachineId(row.fingerprint) === hubMachine) ?? bindings[0] ?? null;

  const mint = async () => {
    setBusy(true);
    try {
      setCode({ code: await hubAccountApi.mintBindCode(), before: bindings.map(bindingKey) });
    } catch (error) {
      notify(error instanceof Error ? error.message : "没拿到绑定码");
    } finally {
      setBusy(false);
    }
  };

  const unbind = async () => {
    if (!binding) return;
    setConfirming(false);
    setBusy(true);
    try {
      await hubAccountApi.unbind(binding.fingerprint);
      reader.current?.invalidate();
      setBindings((rows) => rows?.filter((row) => row.fingerprint !== binding.fingerprint));
      notify("已解绑，那台电脑上的 Navi 当场断开");
      window.setTimeout(() => openMachine(null), 800);
    } catch (error) {
      notify(error instanceof Error ? error.message : "解绑失败");
      reload();
    } finally {
      setBusy(false);
    }
  };

  const online = !!binding && !!presence?.online && presence.machine?.id === hubMachineId(binding.fingerprint);
  const seen = binding?.lastSeenAt ? `上次在线 ${seenLabel(binding.lastSeenAt)}` : "还没连上来过";

  return (
    <section className="settings-section">
      <h2>绑定本机</h2>
      <div className="settings-card">
        {binding ? (
          <div className="settings-row">
            <div>
              <b>{binding.machineName || "我的电脑"}</b>
              <small>
                {online ? "在线" : seen}
                {binding.lastVersion ? ` · ${binding.lastVersion}` : ""} · 指纹 {binding.shortFingerprint}
              </small>
            </div>
            <Button variant="ghost" disabled={busy} onClick={() => setConfirming(true)}>解绑</Button>
          </div>
        ) : null}
        <div className="settings-row">
          <div>
            <b>{binding ? "再绑一台电脑" : "还没绑定本机"}</b>
            <small>
              在自己电脑上的 Navi 里打开 设置 → Hub，填这台 Hub 的地址 <code>{window.location.origin}</code> 和绑定码。
              {binding ? null : "绑好后在这里登录，用的就是那台电脑上的 Navi。"}
            </small>
          </div>
          {!code && <Button variant={binding ? "secondary" : "primary"} disabled={busy} onClick={() => void mint()}>获取绑定码</Button>}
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
      {confirming && binding && (
        <ConfirmDialog
          title="解绑这台电脑"
          message={`「${binding.machineName || binding.shortFingerprint}」上的 Navi 会当场断开，之后在这里登录就用不到它了。`}
          confirmLabel="解绑"
          danger
          busy={busy}
          onConfirm={() => void unbind()}
          onClose={() => setConfirming(false)}
        />
      )}
    </section>
  );
}
