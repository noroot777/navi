import { useState } from "react";
import type { HubBindPreviewView, HubConnectionView } from "@navi/shared/hub";
import { Button, Checkbox, TextInput } from "../components/ui.tsx";
import { hubLocalApi } from "../hub/hubApi.ts";

/**
 * 还没绑 Hub 时的那张卡（docs/hub.md 6.1、6.6）：填 Hub 地址和绑定码 → 先问 Hub「会绑到谁、管理员是谁」→ 显示那段
 * 固定的告知，勾了「我知道」才能绑。告知原文由本机接口给（shared 的 hubBindNotice），这里不另写一份。
 */
export function HubBindForm({ onBound, notify }: { onBound: (view: HubConnectionView) => void; notify: (message: string) => void }) {
  const [hubUrl, setHubUrl] = useState("");
  const [code, setCode] = useState("");
  const [preview, setPreview] = useState<HubBindPreviewView | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "没成功");
    } finally {
      setBusy(false);
    }
  };

  const ask = () => run(async () => {
    setPreview(await hubLocalApi.preview(hubUrl.trim(), code.trim()));
    setAcknowledged(false);
  });

  const bind = () => run(async () => {
    if (!preview) return;
    const view = await hubLocalApi.bind(preview.hubUrl, code.trim());
    notify(`已绑定 ${preview.hubUrl}`);
    onBound(view);
  });

  // 改了地址或码，刚才那份告知就不算数了：它写的是另一台 Hub、另一个管理员。
  const edit = (apply: () => void) => {
    apply();
    setPreview(null);
    setError(null);
  };

  return (
    <section className="settings-section">
      <h2>绑定</h2>
      <div className="settings-card">
        <div className="settings-row">
          <div>
            <b>Hub 地址</b>
            <small>你在浏览器里打开 Hub 用的那个地址。</small>
          </div>
          <TextInput value={hubUrl} placeholder="https://navi.example.com" disabled={busy} spellCheck={false} aria-label="Hub 地址"
            onChange={(event) => edit(() => setHubUrl(event.target.value))} />
        </div>
        <div className="settings-row">
          <div>
            <b>绑定码</b>
            <small>登录 Hub 后在「我的账号 → 绑定本机」拿，10 分钟内有效。</small>
          </div>
          <TextInput value={code} placeholder="XXXX-XXXX-XXXX" disabled={busy} spellCheck={false} autoComplete="off" aria-label="绑定码"
            onChange={(event) => edit(() => setCode(event.target.value))} />
        </div>
        {preview ? (
          <div className="settings-row hub-bind-notice">
            <div>
              <b>绑到 {preview.preview.account.name}</b>
              <small>{preview.notice}</small>
              <Checkbox checked={acknowledged} disabled={busy} onChange={setAcknowledged} label="我知道，只绑我信任的人运营的 Hub" />
            </div>
            <Button variant="primary" disabled={busy || !acknowledged} onClick={() => void bind()}>{busy ? "正在绑定…" : "绑定"}</Button>
          </div>
        ) : (
          <div className="settings-row">
            <div>{error ? <small className="hub-error">{error}</small> : null}</div>
            <Button variant="primary" disabled={busy || !hubUrl.trim() || !code.trim()} onClick={() => void ask()}>
              {busy ? "正在问 Hub…" : "下一步"}
            </Button>
          </div>
        )}
        {preview && error ? <div className="settings-row"><small className="hub-error">{error}</small></div> : null}
      </div>
    </section>
  );
}
