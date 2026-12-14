import { useState } from "react";
import { BOT_NAME_MAX, BOT_PERSONA_MAX, botAvatarSeeds, type BotAvatar, type BotView } from "@navi/shared/bot";
import { Robot } from "@phosphor-icons/react";
import { api } from "../lib/api.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { BotAvatarPicker } from "./BotAvatarPicker.tsx";

// 窄栏「新建 Bot」那颗 + 打开的小框（docs/bots.md §7）：名字、头像、人设（选填），不给模板。执行器用全局默认，
// 之后在设置或回复框那颗胶囊里改。建好直接进它的对话。
export function CreateBotDialog({ onClose, onCreated, notify }: {
  onClose: () => void;
  onCreated: (bot: BotView) => void;
  notify: (message: string) => void;
}) {
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState<BotAvatar>(() => ({ kind: "seed", seed: botAvatarSeeds(1)[0]! }));
  const [persona, setPersona] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const create = async () => {
    if (!name.trim() || busy || uploading) return;
    setBusy(true);
    try {
      onCreated(await api.createBot({ name: name.trim(), avatar, persona: persona.trim() }));
    } catch (error) {
      notify(error instanceof Error ? error.message : "Bot 没建成");
    } finally {
      setBusy(false);
    }
  };
  return (
    <ConfirmDialog title="新建 Bot" message="" className="bot-dialog" icon={<Robot size={20} weight="duotone" />} confirmLabel="创建" confirmDisabled={!name.trim() || uploading} busy={busy} onClose={onClose} onConfirm={() => void create()}>
      <div className="quick-create-fields bot-form">
        <BotAvatarPicker value={avatar} onChange={setAvatar} onPendingChange={setUploading} notify={notify} />
        <label><span>名字</span><input autoFocus maxLength={BOT_NAME_MAX} value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label><span>人设（选填）</span><textarea className="bot-persona-input" rows={4} maxLength={BOT_PERSONA_MAX} value={persona} onChange={(event) => setPersona(event.target.value)} /></label>
      </div>
    </ConfirmDialog>
  );
}
