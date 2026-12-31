import { useRef, useState } from "react";
import type { PushKeyView } from "@navi/shared/hub-push";
import { Button, TextInput } from "../components/ui.tsx";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { said } from "./hubPush.ts";
import { hubAccountApi } from "./hubApi.ts";

const KEYS_URL = "https://developer.apple.com/account/resources/authkeys/list";
/** 苹果给的 `.p8` 不到 300 字节。 */
const MAX_FILE_BYTES = 16 * 1024;

/** 苹果下载下来的文件名里就是 Key ID（重复下载时浏览器会在后面加 ` (1)`）。 */
const keyIdOf = (fileName: string): string | null => /^AuthKey_([A-Z0-9]{10})(?![A-Z0-9])/.exec(fileName)?.[1] ?? null;

export function HubPushKeyDialog({ current, onSaved, onClose }: { current: PushKeyView; onSaved: (next: PushKeyView) => void; onClose: () => void }) {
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
      message="苹果只让应用所属的开发者团队给它发通知：手机上装的是自己编译的 Navi 时，才用得上自己的密钥。"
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
