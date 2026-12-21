import { useCallback, useEffect, useRef, useState } from "react";
import { DEFAULT_HUB_LOCAL_PERMISSIONS, type HubConnectionView, type HubLocalPermissions } from "@navi/shared/hub";
import { useIsMultiUser } from "../auth/authContext.ts";
import { Button, StatusChip, Toggle } from "../components/ui.tsx";
import { hubLocalApi } from "../hub/hubApi.ts";
import { coalescedReader, type CoalescedReader } from "../lib/coalescedReader.ts";
import type { Notify } from "../lib/notify.ts";
import { useNow } from "../lib/useNow.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { HubAuditCard } from "./HubAuditCard.tsx";
import { HubBindForm } from "./HubBindForm.tsx";
import { tunnelSummary } from "./hubConnectionText.ts";
import { HubExportRow, HubUploadButton } from "./HubWebAction.tsx";
import { SettingsPathText } from "./SettingsPathText.tsx";
import type { SettingsSection } from "./sections.ts";
import "../hub/hub.css";

const POLL_MS = 3_000;

/** 本机能收紧的四项（6.4）。顺序、名字、说明都照设计稿那张表。 */
const PERMISSIONS: { key: keyof HubLocalPermissions; name: string; note: string }[] = [
  { key: "terminal", name: "终端与常用命令", note: "打开后，经 Hub 能在这台电脑上执行任意命令。" },
  { key: "fsBrowse", name: "浏览本机目录", note: "加项目时用；只能看到这台电脑的机主能看到的目录。" },
  { key: "executors", name: "修改执行器、供应商和 API key", note: "关掉后经 Hub 只能用，不能改。" },
  { key: "accept", name: "验收、合并、推送", note: "关掉后这些只能在这台电脑上点。" },
];

/**
 * 设置 → Hub（docs/hub.md 5.5、6.1、6.4、6.6、第 7、8 节）：这台电脑绑哪台 Hub、隧道此刻怎样、经 Hub 能做什么、
 * 飞书深链改不改、经 Hub 做过什么、断开并解绑。只在这台电脑上直接打开的页面里有（经 Hub 这些接口一律不收）。
 *
 * 状态每 3 秒读一次（隧道在重连、Hub 上有没有这份前端都会自己变）；本页一做成写，就作废在路上的那次读。
 */
export function HubSettings({ notify, onOpen }: { notify: Notify; onOpen: (section: SettingsSection, anchor?: string | null) => void }) {
  const [view, setView] = useState<HubConnectionView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [unbinding, setUnbinding] = useState(false);
  const reader = useRef<CoalescedReader | null>(null);
  const now = useNow(true);
  const multi = useIsMultiUser();

  const settle = useCallback((next: HubConnectionView) => {
    reader.current?.invalidate();
    setView(next);
  }, []);

  useEffect(() => {
    // 首屏也走这个读取器：另开一条不受「作废」管的读，迟到时会把刚写成的开关盖回旧值。
    const read = () => hubLocalApi.connection().then((next) => {
      setLoadError(null);
      return next;
    }, (error: unknown) => {
      setLoadError(error instanceof Error ? error.message : "读不出 Hub 的设置");
      throw error;
    });
    const own = coalescedReader(read, setView);
    reader.current = own;
    own.reload();
    const timer = window.setInterval(() => own.reload(), POLL_MS);
    return () => {
      window.clearInterval(timer);
      own.close();
      reader.current = null;
    };
  }, []);

  const act = async (work: () => Promise<HubConnectionView>, done?: string) => {
    setBusy(true);
    try {
      settle(await work());
      if (done) notify(done);
    } catch (error) {
      notify(error instanceof Error ? error.message : "没改成");
    } finally {
      setBusy(false);
    }
  };

  const unbind = async () => {
    setUnbinding(false);
    setBusy(true);
    try {
      const outcome = await hubLocalApi.unbind();
      settle(outcome.view);
      if (outcome.warning) notify(outcome.warning, { sticky: true });
      else notify("已断开并解绑");
    } catch (error) {
      notify(error instanceof Error ? error.message : "解绑失败");
    } finally {
      setBusy(false);
    }
  };

  const heading = (
    <header className="settings-heading">
      <div>
        <h1>Hub</h1>
        <p>绑定一台 Hub 后，在任何网络下用手机或浏览器登录它，用的就是这台电脑上的 Navi。</p>
      </div>
    </header>
  );
  if (!view) return <>{heading}{loadError ? <div className="settings-empty">{loadError}</div> : null}</>;

  const cleanup = view.cleanup.pending > 0 ? (
    <div className="settings-row">
      <div>
        <b>Hub 上还有 {view.cleanup.pending} 条旧绑定没撤回</b>
        <small>{view.cleanup.lastError ? `${view.cleanup.lastError}。` : ""}这台电脑会在连得上 Hub 时自动重试。</small>
      </div>
    </div>
  ) : null;

  if (!view.bound) {
    return (
      <>
        {heading}
        {cleanup ? <section className="settings-section"><div className="settings-card">{cleanup}</div></section> : null}
        {multi
          ? <div className="settings-empty">第一期只有自用的 Navi 能绑定 Hub：多人实例里，经 Hub 来的请求认不出是哪个人。</div>
          : <HubBindForm notify={notify} onBound={settle} />}
      </>
    );
  }

  const summary = tunnelSummary(view, now);
  const account = view.account;
  const webMissing = view.tunnel.state === "connected" && view.enabled && view.web.webOnHub === false;
  const feishu = view.feishuLink?.pending ? view.feishuLink : null;
  const permissions = view.permissions ?? DEFAULT_HUB_LOCAL_PERMISSIONS;

  return (
    <>
      {heading}
      <section className="settings-section">
        <h2>连接</h2>
        <div className="settings-card">
          <div className="settings-row">
            <div>
              <b>{view.hubUrl}</b>
              <small><StatusChip tone={summary.tone}>{summary.text}</StatusChip></small>
              {summary.detail.map((line) => <small key={line}>{line}</small>)}
            </div>
            {webMissing && account?.admin ? <HubUploadButton notify={notify} onDone={() => reader.current?.reload()} /> : null}
          </div>
          {webMissing && !account?.admin ? <HubExportRow view={view} notify={notify} /> : null}
          <div className="settings-row">
            <div>
              <b>Hub 账号</b>
              <small>{account ? `${account.name}${account.admin ? " · Hub 管理员" : ""}` : "—"} · 这台电脑的指纹 {view.shortFingerprint}</small>
            </div>
          </div>
          <div className="settings-row">
            <div>
              <b>允许经 Hub 访问</b>
              <small>关掉就断开，绑定留着。</small>
            </div>
            <Toggle name="允许经 Hub 访问" label={view.enabled ? "已开启" : "已关闭"} checked={view.enabled} disabled={busy}
              onChange={(checked) => void act(() => hubLocalApi.patch({ enabled: checked }))} />
          </div>
          {cleanup}
        </div>
      </section>

      <section className="settings-section">
        <h2>经 Hub 能做的事</h2>
        <div className="settings-card">
          {PERMISSIONS.map(({ key, name, note }) => (
            <div className="settings-row" key={key}>
              <div>
                <b>{name}</b>
                <small>{note}</small>
              </div>
              <Toggle name={name} label={permissions[key] ? "已开启" : "已关闭"} checked={permissions[key]} disabled={busy}
                onChange={(checked) => void act(() => hubLocalApi.patch({ permissions: { [key]: checked } }))} />
            </div>
          ))}
        </div>
      </section>

      {feishu ? (
        <section className="settings-section">
          <h2>飞书深链</h2>
          <div className="settings-card">
            <div className="settings-row">
              <div>
                <b>飞书卡片里的链接改指 Hub 吗？</b>
                <small>
                  现在是 <code>{feishu.current}</code>。改成 <code>{feishu.hub}</code> 后，已发出、飞书不允许再改的老卡片仍指向原地址；
                  原地址停用后，那些老链接会打不开。以后想改，在 <SettingsPathText text="设置 → 飞书" onOpen={onOpen} /> 里填。
                </small>
              </div>
              <span className="settings-row-actions">
                <Button variant="primary" disabled={busy} onClick={() => void act(() => hubLocalApi.answerFeishuLink("hub"), "飞书深链改成了 Hub 的地址")}>改成 Hub</Button>
                <Button variant="ghost" disabled={busy} onClick={() => void act(() => hubLocalApi.answerFeishuLink("keep"))}>不改</Button>
              </span>
            </div>
          </div>
        </section>
      ) : null}

      <HubAuditCard />

      <section className="settings-section">
        <div className="settings-card">
          <div className="settings-row">
            <div>
              <b>断开并解绑</b>
              <small>这台电脑不再连这台 Hub，Hub 上的绑定一起撤掉。</small>
            </div>
            <Button variant="danger" disabled={busy} onClick={() => setUnbinding(true)}>断开并解绑</Button>
          </div>
        </div>
      </section>

      {unbinding && (
        <ConfirmDialog
          title="断开并解绑"
          message={`这台电脑会当场断开 ${view.hubUrl}，经 Hub 开着的页面随之失效；要再用得在 Hub 上拿新的绑定码重新绑。`}
          confirmLabel="断开并解绑"
          danger
          busy={busy}
          onConfirm={() => void unbind()}
          onClose={() => setUnbinding(false)}
        />
      )}
    </>
  );
}
