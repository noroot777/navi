import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { BOT_NAME_MAX, BOT_PERSONA_MAX, botAvatarSeeds, type BotAvatar, type BotView } from "@navi/shared/bot";
import { Robot } from "@phosphor-icons/react";
import { api } from "../lib/api.ts";
import { ApiError } from "../lib/apiClient.ts";
import { createClientId } from "../lib/clientId.ts";
import type { Notify } from "../lib/notify.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { BotAvatarPicker } from "./BotAvatarPicker.tsx";
import type { useBots } from "./useBots.ts";

// 窄栏「新建 Bot」那颗 + 打开的小框（docs/bots.md §7）：名字、头像、人设（选填），不给模板。执行器用全局默认，
// 之后在设置或回复框那颗胶囊里改。建好直接进它的对话。
export function CreateBotDialog({ onClose, onCreated, creation, notify }: {
  onClose: () => void;
  onCreated: (bot: BotView) => void;
  creation: ReturnType<typeof useBots>["creation"];
  notify: Notify;
}) {
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState<BotAvatar>(() => ({ kind: "seed", seed: botAvatarSeeds(1)[0]! }));
  const [persona, setPersona] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [uploading, setUploading] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  const submitting = useRef(false);
  const dismissed = useRef(false);
  const { active, refresh, bots } = creation;
  useLayoutEffect(() => {
    dismissed.current = false;
    return () => { dismissed.current = true; };
  }, []);
  const close = () => {
    dismissed.current = true;
    onClose();
  };

  // 第一趟核对没读到，后续 bots.changed 或重连补回了这次创建。
  const found = unconfirmed && bots.find((bot) => bot.creationRequestId === unconfirmed);
  useEffect(() => {
    if (!found || busy || dismissed.current || !active.current) return;
    dismissed.current = true;
    onClose();
    notify(`已创建 ${found.name}`);
  }, [found, busy, active, onClose, notify]);

  const check = async (requestId: string, message: string) => {
    const list = await refresh();
    if (!active.current) return;
    const match = list?.find((bot) => bot.creationRequestId === requestId);
    if (match) {
      if (!dismissed.current) close();
      notify(`已创建 ${match.name}`);
    } else if (dismissed.current) {
      notify(message, { sticky: true });
    } else {
      setFailure(message);
      setUnconfirmed(requestId);
      setBusy(false);
    }
  };

  const create = async () => {
    // 回车与点击可在同一次渲染内先后进来。只有明确拒绝才允许这个表单再发 POST。
    if (!name.trim() || submitting.current || uploading || dismissed.current || !active.current) return;
    submitting.current = true;
    setBusy(true);
    setFailure("");
    const requestId = createClientId();
    let bot: BotView;
    try {
      bot = await api.createBot({ name: name.trim(), avatar, persona: persona.trim() }, requestId, AbortSignal.timeout(15_000));
      if (!bot?.id) throw new Error("未收到 Bot 信息");
    } catch (error) {
      if (!active.current) return;
      const unknown = error instanceof ApiError && (error.body as { outcome?: string } | null)?.outcome === "unknown";
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && !unknown) {
        if (dismissed.current) notify(`创建「${name.trim()}」失败，${error.message}`, { sticky: true });
        else {
          submitting.current = false;
          setFailure(error.message);
          setBusy(false);
        }
        return;
      }
      const detail = error instanceof ApiError ? `（${error.message}）` : "";
      await check(requestId, `未能确认「${name.trim()}」是否创建成功${detail}，请核对 Bot 列表。`);
      return;
    }
    if (!active.current) return;
    if (dismissed.current) {
      // 这时用户可能已经切走、又开了新建框，甚至改过了这个 Bot。只读最新列表。
      void refresh();
      notify(`已创建 ${bot.name}`);
      return;
    }
    onCreated(bot);
  };

  return (
    <ConfirmDialog title="新建 Bot" message="" className="bot-dialog" icon={<Robot size={20} weight="duotone" />}
      confirmLabel={unconfirmed ? "重新核对" : "创建"} confirmDisabled={!name.trim() || uploading} busy={busy} allowCloseWhenBusy
      cancelLabel={busy ? "后台等待" : unconfirmed ? "关闭" : "取消"} onClose={close} onConfirm={() => {
        if (!unconfirmed) return void create();
        setBusy(true);
        void check(unconfirmed, failure);
      }}>
      {failure && <p className="bot-create-error" role="alert">{failure}</p>}
      <div className="quick-create-fields bot-form" inert={busy || !!unconfirmed}>
        <BotAvatarPicker value={avatar} onChange={setAvatar} onPendingChange={setUploading} notify={notify} />
        <label><span>名字</span><input autoFocus maxLength={BOT_NAME_MAX} value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label><span>人设（选填）</span><textarea className="bot-persona-input" rows={4} maxLength={BOT_PERSONA_MAX} value={persona} onChange={(event) => setPersona(event.target.value)} /></label>
      </div>
    </ConfirmDialog>
  );
}
