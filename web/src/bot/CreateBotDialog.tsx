import { useState } from "react";
import { BOT_NAME_MAX, BOT_PERSONA_MAX, type BotView } from "@navi/shared/bot";
import { Robot } from "@phosphor-icons/react";
import { api } from "../lib/api.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";

// 窄栏「新建 Bot」那颗 + 打开的小框。头像先用服务端随手给的那一张；挑头像、上传由 Bot 页面那条任务补上
// （docs/bots.md §7「新建与设置」）。执行器用全局默认。建好直接进它。
export function CreateBotDialog({ onClose, onCreated, notify }: {
  onClose: () => void;
  onCreated: (bot: BotView) => void;
  notify: (message: string) => void;
}) {
  const [name, setName] = useState("");
  const [persona, setPersona] = useState("");
  const [busy, setBusy] = useState(false);
  const create = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      onCreated(await api.createBot({ name: name.trim(), persona: persona.trim() }));
    } catch (error) {
      notify(error instanceof Error ? error.message : "Bot 没建成");
    } finally {
      setBusy(false);
    }
  };
  return (
    <ConfirmDialog title="新建 Bot" message="跨项目干活的助手：能看你的项目、派任务，自己不改代码。" icon={<Robot size={20} weight="duotone" />} confirmLabel="创建" confirmDisabled={!name.trim()} busy={busy} onClose={onClose} onConfirm={() => void create()}>
      <div className="quick-create-fields">
        <label><span>名字</span><input autoFocus maxLength={BOT_NAME_MAX} value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label><span>人设（选填）</span><textarea className="bot-persona-input" rows={4} maxLength={BOT_PERSONA_MAX} value={persona} onChange={(event) => setPersona(event.target.value)} /></label>
      </div>
    </ConfirmDialog>
  );
}
