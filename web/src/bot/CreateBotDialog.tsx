import { useRef, useState } from "react";
import { BOT_NAME_MAX, BOT_PERSONA_MAX, botAvatarSeeds, type BotAvatar, type BotView } from "@navi/shared/bot";
import { Robot } from "@phosphor-icons/react";
import { api } from "../lib/api.ts";
import { ApiError } from "../lib/apiClient.ts";
import type { Notify } from "../lib/notify.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { BotAvatarPicker } from "./BotAvatarPicker.tsx";

// 窄栏「新建 Bot」那颗 + 打开的小框（docs/bots.md §7）：名字、头像、人设（选填），不给模板。执行器用全局默认，
// 之后在设置或回复框那颗胶囊里改。建好直接进它的对话。
export function CreateBotDialog({ onClose, onCreated, refreshBots, notify }: {
  onClose: () => void;
  onCreated: (bot: BotView) => void;
  refreshBots: () => Promise<void>;
  notify: Notify;
}) {
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState<BotAvatar>(() => ({ kind: "seed", seed: botAvatarSeeds(1)[0]! }));
  const [persona, setPersona] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [uploading, setUploading] = useState(false);
  const dismissed = useRef(false);
  const close = () => {
    dismissed.current = true;
    onClose();
  };
  const create = async () => {
    if (!name.trim() || busy || uploading || dismissed.current) return;
    setBusy(true);
    setFailure("");
    let bot: BotView;
    try {
      bot = await api.createBot({ name: name.trim(), avatar, persona: persona.trim() }, AbortSignal.timeout(15_000));
    } catch (error) {
      // 回包丢失时写入可能已经提交，重新读列表，避免重发 POST 建出两份。
      const rejected = error instanceof ApiError && error.status >= 400 && error.status < 500;
      if (!rejected) void refreshBots();
      const message = rejected ? error.message : `未能确认「${name.trim()}」是否创建成功，请先查看 Bot 列表。`;
      if (dismissed.current) notify(message, { sticky: true });
      else {
        setFailure(message);
        setBusy(false);
      }
      return;
    }
    if (dismissed.current) {
      // 这时用户可能已经切走、又开了新建框，甚至改过了这个 Bot。只读最新列表。
      void refreshBots();
      notify(`已创建 ${bot.name}`);
      return;
    }
    onCreated(bot);
  };
  return (
    <ConfirmDialog title="新建 Bot" message={failure} className="bot-dialog" icon={<Robot size={20} weight="duotone" />}
      confirmLabel="创建" confirmDisabled={!name.trim() || uploading} busy={busy} allowCloseWhenBusy
      cancelLabel={busy ? "后台等待" : "取消"} onClose={close} onConfirm={() => void create()}>
      <div className="quick-create-fields bot-form" inert={busy}>
        <BotAvatarPicker value={avatar} onChange={setAvatar} onPendingChange={setUploading} notify={notify} />
        <label><span>名字</span><input autoFocus maxLength={BOT_NAME_MAX} value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label><span>人设（选填）</span><textarea className="bot-persona-input" rows={4} maxLength={BOT_PERSONA_MAX} value={persona} onChange={(event) => setPersona(event.target.value)} /></label>
      </div>
    </ConfirmDialog>
  );
}
