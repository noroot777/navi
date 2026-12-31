import { useCallback, useEffect, useRef, useState } from "react";
import type { PushDeviceView, PushKeyView } from "@navi/shared/hub-push";
import type { PushRelayView } from "@navi/shared/push-relay";
import { Button } from "../components/ui.tsx";
import type { Notify } from "../lib/notify.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { hubAccountApi } from "./hubApi.ts";
import { readHubPush, said, type HubPushSetup } from "./hubPush.ts";
import { HubPushKeyDialog } from "./HubPushKeyDialog.tsx";
import { PushRelayRow, PushServingRow } from "./HubPushRelay.tsx";

/**
 * Hub 自己那一页上，管理员管手机通知的那张卡（docs/hub.md 17.2）。缺省经推送中转发，不用配什么；配了自己密钥的，那一行换成
 * 密钥，多出「替别的 Hub 转发」。底下是自己名下开了通知的手机，逐部发测试，结果就写在那一行上。
 */
export function HubPushCard({ notify }: { notify: Notify }) {
  const [setup, setSetup] = useState<HubPushSetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);

  /** 最近一次读的号。答复回来的先后不算数，只有最近那一次读到的才显示；存了、删了以后，在那之前读的也不算。 */
  const latest = useRef(0);

  const read = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const next = await readHubPush();
      if (mine !== latest.current) return;
      setSetup(next);
      setError(null);
    } catch (reason) {
      if (mine === latest.current) setError(said(reason, "读不出手机通知的设置"));
    }
  }, []);
  /** 存了、删了：先照答复显示，再重读一次。 */
  const changed = (next: { key: PushKeyView } | { relay: PushRelayView }) => {
    setSetup((now) => now && { ...now, ...next });
    void read();
  };
  useEffect(() => {
    void read();
    // 去手机上打开了通知再切回来，那部手机就该在这里。
    const onFocus = () => void read();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [read]);

  const remove = async () => {
    setBusy(true);
    try {
      changed({ key: await hubAccountApi.clearPushKey() });
      setRemoving(false);
    } catch (reason) {
      notify(said(reason, "没删掉"));
    } finally {
      setBusy(false);
    }
  };

  if (!setup && !error) return null;
  const { key, relay, devices } = setup ?? { key: null, relay: null, devices: [] };
  /** 有路可发：配了密钥，或者用着中转。 */
  const sending = !!key?.configured || !!relay?.enabled;
  return (
    <section className="settings-section">
      <h2>手机通知</h2>
      <div className="settings-card">
        {error && (
          <div className="settings-row">
            <div><b className="hub-error">{error}</b></div>
            <Button variant="secondary" onClick={() => void read()}>重试</Button>
          </div>
        )}
        {key && (
          <>
            {relay && !key.configured
              ? <PushRelayRow relay={relay} notify={notify} onChanged={(next) => changed({ relay: next })} onUseOwnKey={() => setEditing(true)} />
              : <PushKeyRow pushKey={key} onEdit={() => setEditing(true)} onRemove={() => setRemoving(true)} />}
            {sending && devices.map((device) => <PhoneRow key={device.id} device={device} problem={key.problem ?? relay?.problem ?? null} onTested={() => void read()} />)}
            {sending && !devices.length && (
              <div className="settings-row"><div><small>在 iPhone 上打开通知，就能从这里发测试</small></div></div>
            )}
            {relay && key.configured && <PushServingRow relay={relay} notify={notify} onChanged={(next) => changed({ relay: next })} />}
          </>
        )}
      </div>
      {editing && key && (
        <HubPushKeyDialog current={key} onClose={() => setEditing(false)} onSaved={(next) => { changed({ key: next }); setEditing(false); }} />
      )}
      {removing && (
        <ConfirmDialog
          title="删除推送密钥"
          message={`${relay?.enabled ? "以后经推送中转发，手机打开一次 Navi 就换过去。" : "所有人的手机都不再收到通知。"}${relay?.serving.on ? "替别的 Hub 转发也会关掉。" : ""}要再用这把密钥，得重新上传文件。`}
          confirmLabel="删除"
          danger
          busy={busy}
          onConfirm={() => void remove()}
          onClose={() => setRemoving(false)}
        />
      )}
    </section>
  );
}

function PushKeyRow({ pushKey, onEdit, onRemove }: { pushKey: PushKeyView; onEdit: () => void; onRemove: () => void }) {
  return (
    <div className="settings-row">
      <div>
        <b>苹果推送密钥</b>
        {pushKey.keyId && <small><code>{pushKey.keyId}</code> · <code>{pushKey.teamId}</code></small>}
        {pushKey.problem && <small className="hub-error">{pushKey.problem}</small>}
      </div>
      {pushKey.configured ? (
        <div className="hub-machine-actions">
          <Button variant="ghost" onClick={onRemove}>删除</Button>
          <Button variant="secondary" onClick={onEdit}>更换</Button>
        </div>
      ) : (
        <Button variant="secondary" onClick={onEdit}>配置</Button>
      )}
    </div>
  );
}

/** `problem`：上面那一行已经写着的，这里不写第二遍。 */
function PhoneRow({ device, problem, onTested }: { device: PushDeviceView; problem: string | null; onTested: () => void }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  /** 登记失效、已经删掉的：这一行留着把原因说完，不再给按钮。 */
  const [removed, setRemoved] = useState(false);

  const test = async () => {
    setBusy(true);
    setResult(null);
    try {
      const outcome = await hubAccountApi.testPush(device.id);
      setResult(outcome.ok ? { ok: true, text: "苹果收下了，手机上应该已经弹出来" } : { ok: false, text: outcome.error });
      if (!outcome.ok && outcome.removed) setRemoved(true);
      // 登记删掉了先不重读：一重读这一行连同原因就没了。
      else onTested();
    } catch (reason) {
      setResult({ ok: false, text: said(reason, "没发出去") });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings-row">
      <div>
        <b>{device.name}{device.environment === "development" && <span className="hub-machine-tag"> 开发版</span>}</b>
        {device.current === false && !result && <small>在手机上打开一次 Navi，换到现在的设置</small>}
        {result && <small role="status" className={result.ok ? undefined : "hub-error"}>{result.text === problem ? "没发出去" : result.text}</small>}
      </div>
      {!removed && <Button variant="secondary" disabled={busy} onClick={() => void test()}>{busy ? "正在发…" : "发测试"}</Button>}
    </div>
  );
}
