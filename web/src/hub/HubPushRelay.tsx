import { useEffect, useState } from "react";
import type { PushRelayPatch, PushRelayView, RelayRefusal, RelayUsage } from "@navi/shared/push-relay";
import { IconMenu } from "../components/IconMenu.tsx";
import { Button, TextInput, Toggle } from "../components/ui.tsx";
import type { Notify } from "../lib/notify.ts";
import { shortOf } from "../settings/handoffTargetUi.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { said } from "./hubPush.ts";
import { hubAccountApi } from "./hubApi.ts";

const hostOf = (url: string): string => url.replace(/^https:\/\//, "");

/** 没有自己的密钥时的那一行：经哪个中转发，用不用。 */
export function PushRelayRow({ relay, notify, onChanged, onUseOwnKey }: {
  relay: PushRelayView; notify: Notify; onChanged: (next: PushRelayView) => void; onUseOwnKey: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const patch = async (change: PushRelayPatch) => {
    setBusy(true);
    try {
      onChanged(await hubAccountApi.setPushRelay(change));
    } catch (reason) {
      notify(said(reason, "没改成"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="settings-row">
      <div>
        <b>经推送中转发</b>
        <small><code>{hostOf(relay.url)}</code></small>
        {relay.problem && <small className="hub-error">{relay.problem}</small>}
      </div>
      <div className="hub-machine-actions">
        <IconMenu align="end" items={[
          { label: "更换中转地址", onPick: () => setEditing(true) },
          { label: "用自己的推送密钥", onPick: onUseOwnKey },
        ]} />
        <Toggle name="经推送中转发" label={relay.enabled ? "已开启" : "已关闭"} checked={relay.enabled} disabled={busy} onChange={(enabled) => void patch({ enabled })} />
      </div>
      {editing && <RelayUrlDialog relay={relay} onClose={() => setEditing(false)} onSaved={(next) => { onChanged(next); setEditing(false); }} />}
    </div>
  );
}

function RelayUrlDialog({ relay, onSaved, onClose }: { relay: PushRelayView; onSaved: (next: PushRelayView) => void; onClose: () => void }) {
  const [url, setUrl] = useState(relay.isDefault ? "" : relay.url);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      onSaved(await hubAccountApi.setPushRelay({ url: url.trim() }));
    } catch (reason) {
      setError(said(reason, "没存下来"));
      setBusy(false);
    }
  };
  return (
    <ConfirmDialog
      title="推送中转" eyebrow="" message="已经打开通知的手机，打开一次 Navi 就换过来。" confirmLabel="保存"
      busy={busy} confirmDisabled={!url.trim() && relay.isDefault} onConfirm={() => void save()} onClose={onClose}
    >
      <label className="hub-key-field">
        <span>地址</span>
        <TextInput autoComplete="off" spellCheck={false} placeholder={relay.isDefault ? relay.url : "留空用缺省的"} value={url} disabled={busy} onChange={(event) => setUrl(event.target.value)} />
      </label>
      {error && <p className="hub-error" role="alert">{error}</p>}
    </ConfirmDialog>
  );
}

/** 配了自己的密钥才有的那一行：替别的 Hub 转发。 */
export function PushServingRow({ relay, notify, onChanged }: { relay: PushRelayView; notify: Notify; onChanged: (next: PushRelayView) => void }) {
  const { on, url, sent, failed } = relay.serving;
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [looking, setLooking] = useState(false);
  const serve = async (next: boolean) => {
    setBusy(true);
    try {
      onChanged(await hubAccountApi.servePushRelay(next));
    } catch (reason) {
      notify(said(reason, next ? "没打开" : "没关掉"));
    } finally {
      setBusy(false);
      setAsking(false);
    }
  };
  return (
    <>
      <div className="settings-row">
        <div>
          <b>替别的 Hub 转发手机通知</b>
          {on && url && <small><code>{hostOf(url)}</code></small>}
          {on && <small>最近 7 天 {sent} 条{failed > 0 && `，没发成 ${failed} 条`}</small>}
        </div>
        <div className="hub-machine-actions">
          {on && <Button variant="ghost" aria-expanded={looking} onClick={() => setLooking(!looking)}>{looking ? "收起" : "查看"}</Button>}
          <Toggle name="替别的 Hub 转发手机通知" label={on ? "已开启" : "已关闭"} checked={on} disabled={busy} onChange={(next) => next ? setAsking(true) : void serve(false)} />
        </div>
        {asking && (
          <ConfirmDialog
            title="替别的 Hub 转发手机通知" eyebrow=""
            message={`这是对外的服务：任何人自建的 Hub 都能经${url ? ` ${hostOf(url)} ` : "这台 Hub"}给装了官方 Navi 的 iPhone 发通知，用的是这把推送密钥。通知内容是加密的，这台 Hub 看不到。`}
            confirmLabel="打开" busy={busy} onConfirm={() => void serve(true)} onClose={() => setAsking(false)}
          />
        )}
      </div>
      {on && looking && <RelayUsageRows notify={notify} />}
    </>
  );
}

const REASONS: Partial<Record<RelayRefusal, string>> = {
  gone: "手机的登记失效",
  limited: "超出限额",
  banned: "来自停用的 Hub",
  key: "苹果不认推送密钥",
  apple: "连不上苹果",
  refused: "苹果没有收",
};

function RelayUsageRows({ notify }: { notify: Notify }) {
  const [usage, setUsage] = useState<RelayUsage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    hubAccountApi.pushRelayUsage().then(setUsage, (reason: unknown) => setError(said(reason, "读不出来")));
  }, []);
  const ban = async (fingerprint: string, banned: boolean) => {
    setBusy(true);
    try {
      setUsage(await hubAccountApi.banPushHub(fingerprint, banned));
    } catch (reason) {
      notify(said(reason, banned ? "没停用" : "没恢复"));
    } finally {
      setBusy(false);
    }
  };
  if (error) return <div className="settings-row"><div><small className="hub-error" role="alert">{error}</small></div></div>;
  if (!usage) return null;
  return (
    <>
      {usage.reasons.length > 0 && (
        <div className="settings-row"><div><small>没发成：{usage.reasons.map(({ code, count }) => `${REASONS[code] ?? code} ${count}`).join("，")}</small></div></div>
      )}
      {!usage.hubs.length && <div className="settings-row"><div><small>还没有 Hub 用过</small></div></div>}
      {usage.hubs.map((hub) => (
        <div className="settings-row" key={hub.fingerprint}>
          <div>
            <small><code>{shortOf(hub.fingerprint)}</code></small>
            <small>{hub.phones} 部手机 · {hub.sent} 条{hub.failed > 0 && ` · 没发成 ${hub.failed} 条`}{hub.banned && " · 已停用"}</small>
          </div>
          <Button variant="ghost" disabled={busy} onClick={() => void ban(hub.fingerprint, !hub.banned)}>{hub.banned ? "恢复" : "停用"}</Button>
        </div>
      ))}
    </>
  );
}
