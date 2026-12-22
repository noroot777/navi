import { useState } from "react";
import type { HubConnectionView } from "@navi/shared/hub";
import { CopyButton } from "../components/CopyButton.tsx";
import { Button, TextInput } from "../components/ui.tsx";
import { hubLocalApi } from "../hub/hubApi.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";

/**
 * Hub 上还没有这台电脑这份前端时，那一行末尾的动作（docs/hub.md 5.5）：
 *  · 绑的是 Hub 管理员 →「把这份前端传到 Hub」，每次现输自己的个人密钥（本机不存）；
 *  · 不是 →「导出前端包」，交给管理员在服务器上导入，命令就附在旁边。
 */
export function HubUploadButton({ notify, onDone }: { notify: (message: string) => void; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    setOpen(false);
    setKey("");
    setError(null);
  };

  const upload = async () => {
    setBusy(true);
    setError(null);
    try {
      const { build, already } = await hubLocalApi.uploadWeb(key.trim());
      close();
      notify(`${already ? "Hub 上已经有这份前端" : "已传到 Hub"}（${build.version} · ${build.webHash.slice(0, 12)}）`);
      onDone();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "没传上去");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button onClick={() => setOpen(true)}>把这份前端传到 Hub</Button>
      {open && (
        <ConfirmDialog
          title="把这份前端传到 Hub"
          message="这份前端没有官方签名。导入后，凡是报出同一指纹的本机，Hub 都会把它发给对应的浏览器。"
          confirmLabel={busy ? "正在上传…" : "上传"}
          busy={busy}
          confirmDisabled={!key.trim()}
          onConfirm={() => void upload()}
          onClose={close}
        >
          <label className="hub-key-field">
            <span>Hub 管理员的个人密钥</span>
            <TextInput type="password" autoFocus autoComplete="off" value={key} disabled={busy} onChange={(event) => setKey(event.target.value)} />
            <small>只用这一次，这台电脑不存。</small>
          </label>
          {error ? <p className="hub-error">{error}</p> : null}
        </ConfirmDialog>
      )}
    </>
  );
}

export function HubExportRow({ view, notify }: { view: HubConnectionView; notify: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [command, setCommand] = useState<string | null>(null);
  const admins = view.account?.admins.join("、") || "管理员";
  const shown = command ?? view.web.importCommand;

  const exportWeb = async () => {
    setBusy(true);
    try {
      const { blob, name, command: next } = await hubLocalApi.exportWeb();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setCommand(next);
    } catch (failure) {
      notify(failure instanceof Error ? failure.message : "导出失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings-row">
      <div>
        <b>只有 Hub 管理员（{admins}）能收自己构建的前端</b>
        <small>导出前端包交给他，在服务器上执行：</small>
        {shown ? (
          <span className="hub-command">
            <code>{shown}</code>
            <CopyButton value={shown} label="复制" />
          </span>
        ) : null}
      </div>
      <Button disabled={busy} onClick={() => void exportWeb()}>{busy ? "正在打包…" : "导出前端包"}</Button>
    </div>
  );
}
