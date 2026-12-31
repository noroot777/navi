import { useCallback, useEffect, useRef, useState } from "react";
import type { PushDeviceView, PushKeyView } from "@navi/shared/hub-push";
import { Button, TextInput } from "../components/ui.tsx";
import type { Notify } from "../lib/notify.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { hubAccountApi } from "./hubApi.ts";

const KEYS_URL = "https://developer.apple.com/account/resources/authkeys/list";
/** 苹果给的 `.p8` 不到 300 字节。 */
const MAX_FILE_BYTES = 16 * 1024;

const said = (reason: unknown, fallback: string): string => reason instanceof Error ? reason.message : fallback;

/** 苹果下载下来的文件名里就是 Key ID（重复下载时浏览器会在后面加 ` (1)`）。 */
const keyIdOf = (fileName: string): string | null => /^AuthKey_([A-Z0-9]{10})(?![A-Z0-9])/.exec(fileName)?.[1] ?? null;

/**
 * Hub 自己那一页上，管理员配手机通知的那张卡（docs/hub.md 17.2）。没配时只有一个入口，配置项点开才出；配好以后底下是
 * 自己名下开了通知的手机，逐部发测试，结果就写在那一行上。
 */
export function HubPushCard({ notify }: { notify: Notify }) {
  const [key, setKey] = useState<PushKeyView | null>(null);
  const [devices, setDevices] = useState<PushDeviceView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);

  /** 最近一次读的号。答复回来的先后不算数，只有最近那一次读到的才显示；存了、删了以后，在那之前读的也不算。 */
  const latest = useRef(0);

  const read = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const [nextKey, status] = await Promise.all([hubAccountApi.pushKey(), hubAccountApi.push()]);
      if (mine !== latest.current) return;
      setKey(nextKey);
      setDevices(status.devices);
      setError(null);
    } catch (reason) {
      if (mine === latest.current) setError(said(reason, "读不出手机通知的设置"));
    }
  }, []);
  /** 存了、删了：先照答复显示，再重读一次。 */
  const changed = (next: PushKeyView) => {
    setKey(next);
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
      changed(await hubAccountApi.clearPushKey());
      setRemoving(false);
    } catch (reason) {
      notify(said(reason, "没删掉"));
    } finally {
      setBusy(false);
    }
  };

  if (!key && !error) return null;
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
            <div className="settings-row">
              <div>
                <b>苹果推送密钥</b>
                {key.keyId && <small><code>{key.keyId}</code> · <code>{key.teamId}</code></small>}
                {key.problem && <small className="hub-error">{key.problem}</small>}
              </div>
              {key.configured ? (
                <div className="hub-machine-actions">
                  <Button variant="ghost" onClick={() => setRemoving(true)}>删除</Button>
                  <Button variant="secondary" onClick={() => setEditing(true)}>更换</Button>
                </div>
              ) : (
                <Button variant="secondary" onClick={() => setEditing(true)}>配置</Button>
              )}
            </div>
            {key.configured && devices.map((device) => <PhoneRow key={device.id} device={device} keyProblem={key.problem} onTested={() => void read()} />)}
            {key.configured && !devices.length && (
              <div className="settings-row"><div><small>在 iPhone 上打开通知，就能从这里发测试</small></div></div>
            )}
          </>
        )}
      </div>
      {editing && key && (
        <PushKeyDialog current={key} onClose={() => setEditing(false)} onSaved={(next) => { changed(next); setEditing(false); }} />
      )}
      {removing && (
        <ConfirmDialog
          title="删除推送密钥"
          message="所有人的手机都不再收到通知。要再打开，得重新上传密钥文件。"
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

function PhoneRow({ device, keyProblem, onTested }: { device: PushDeviceView; keyProblem: string | null; onTested: () => void }) {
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
        {result && <small role="status" className={result.ok ? undefined : "hub-error"}>{result.text === keyProblem ? "没发出去" : result.text}</small>}
      </div>
      {!removed && <Button variant="secondary" disabled={busy} onClick={() => void test()}>{busy ? "正在发…" : "发测试"}</Button>}
    </div>
  );
}

function PushKeyDialog({ current, onSaved, onClose }: { current: PushKeyView; onSaved: (next: PushKeyView) => void; onClose: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [keyId, setKeyId] = useState(current.keyId ?? "");
  const [teamId, setTeamId] = useState(current.teamId ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);

  // 选的时候只记下是哪个文件，存的时候才读：换着选几个，存的总是看得见的那一个。
  const pick = (chosen: File) => {
    setError(null);
    if (chosen.size > MAX_FILE_BYTES) return setError("这个文件不是苹果的推送密钥：要的是从开发者后台下载的 .p8 文件");
    setFile(chosen);
    const found = keyIdOf(chosen.name);
    if (found) setKeyId(found);
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const p8 = await file?.text().catch(() => { throw new Error("读不出这个文件，重新选一次"); });
      onSaved(await hubAccountApi.savePushKey({ keyId: keyId.trim(), teamId: teamId.trim(), ...(p8 === undefined ? {} : { p8 }) }));
    } catch (reason) {
      setError(said(reason, "没存下来"));
      setBusy(false);
    }
  };

  // 已经配过、文件也认得出来的，可以只改两个编号。
  const canKeepFile = !!current.keyId;
  return (
    <ConfirmDialog
      title="苹果推送密钥"
      eyebrow=""
      message="通知的标题和正文会经过 Hub 和苹果的服务器。"
      confirmLabel="保存"
      busy={busy}
      confirmDisabled={!keyId.trim() || !teamId.trim() || (!file && !canKeepFile)}
      onConfirm={() => void save()}
      onClose={onClose}
    >
      <div className="hub-key-field">
        <span>密钥文件（.p8）</span>
        <div className="hub-push-file">
          <input
            ref={picker}
            type="file"
            accept=".p8"
            hidden
            aria-label="密钥文件"
            onChange={(event) => {
              const chosen = event.target.files?.[0];
              event.target.value = "";
              if (chosen) pick(chosen);
            }}
          />
          <Button variant="secondary" disabled={busy} onClick={() => picker.current?.click()}>选择文件</Button>
          {file ? <code>{file.name}</code> : <a href={KEYS_URL} target="_blank" rel="noreferrer">去苹果开发者后台下载</a>}
        </div>
      </div>
      <label className="hub-key-field">
        <span>Key ID</span>
        <TextInput autoComplete="off" spellCheck={false} maxLength={10} value={keyId} disabled={busy} onChange={(event) => setKeyId(event.target.value.toUpperCase())} />
      </label>
      <label className="hub-key-field">
        <span>Team ID</span>
        <TextInput autoComplete="off" spellCheck={false} maxLength={10} value={teamId} disabled={busy} onChange={(event) => setTeamId(event.target.value.toUpperCase())} />
      </label>
      {error && <p className="hub-error" role="alert">{error}</p>}
    </ConfirmDialog>
  );
}
