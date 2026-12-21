import { useCallback, useEffect, useState } from "react";
import type { HubBindCode, HubBindingView } from "@navi/shared/hub";
import { useAuth } from "../auth/authContext.ts";
import { CopyButton } from "../components/CopyButton.tsx";
import { Button } from "../components/ui.tsx";
import { seenLabel } from "../lib/pairing.ts";
import type { Notify } from "../lib/notify.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { hubAccountApi } from "./hubApi.ts";
import { shortWhen } from "./hubVersion.ts";
import "./hub.css";

const POLL_MS = 3_000;

/**
 * Hub 上「我的账号 → 绑定本机」（docs/hub.md 6.1）：拿一次性绑定码、看自己绑的是哪台、解绑。
 *
 * 拿了码之后每 3 秒看一眼绑定列表：自己电脑上那边一绑成（多出一条、或换了一台），整页重新打开 `/`。不能只重问
 * 身份就地换成工作台：手上这份页面代码是 Hub 自带的（或者上一台电脑的），绑上之后 Hub 发的是那台电脑自己那一份
 * （docs/hub.md 5.2）。解绑同理，回到 `/` 拿 Hub 自带的那几页。
 */
export function HubBindCard({ notify }: { notify: Notify }) {
  const { state } = useAuth();
  const me = state.user;
  const presence = state.hub;
  const [binding, setBinding] = useState<HubBindingView | null | undefined>(undefined);
  const [code, setCode] = useState<{ code: HubBindCode; before: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const load = useCallback(async () => {
    if (!me) return null;
    const mine = (await hubAccountApi.bindings()).find((row) => row.userId === me.id) ?? null;
    setBinding(mine);
    return mine;
  }, [me]);

  useEffect(() => {
    load().catch((error) => notify(error instanceof Error ? error.message : "读不出绑定"));
  }, [load, notify]);

  // 等着那边绑：绑成了收码、重问身份；码过期了也收。
  useEffect(() => {
    if (!code) return;
    const left = Date.parse(code.code.expiresAt) - Date.now();
    const expire = window.setTimeout(() => setCode(null), Math.max(0, left));
    const poll = window.setInterval(() => {
      void load().then((mine) => {
        const now = mine ? `${mine.fingerprint}@${mine.boundAt}` : null;
        if (!mine || now === code.before) return;
        setCode(null);
        notify(`已绑定 ${mine.machineName || mine.shortFingerprint}，正在打开它`);
        window.setTimeout(() => window.location.assign("/"), 800);
      }, () => {});
    }, POLL_MS);
    return () => {
      window.clearTimeout(expire);
      window.clearInterval(poll);
    };
  }, [code, load, notify]);

  if (!me || binding === undefined) return null;

  const mint = async () => {
    setBusy(true);
    try {
      setCode({ code: await hubAccountApi.mintBindCode(), before: binding ? `${binding.fingerprint}@${binding.boundAt}` : null });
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
      setBinding(null);
      notify("已解绑，那台电脑上的 Navi 当场断开");
      window.setTimeout(() => window.location.assign("/"), 800);
    } catch (error) {
      notify(error instanceof Error ? error.message : "解绑失败");
      await load().catch(() => null);
    } finally {
      setBusy(false);
    }
  };

  const online = presence?.bound && presence.online;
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
            <b>{binding ? "换一台电脑" : "还没绑定本机"}</b>
            <small>
              在自己电脑上的 Navi 里打开 设置 → Hub，填这台 Hub 的地址 <code>{window.location.origin}</code> 和绑定码。
              {binding ? "新绑的会顶掉现在这台。" : "绑好后在这里登录，用的就是那台电脑上的 Navi。"}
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
