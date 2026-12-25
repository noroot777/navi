import { useRef, useState, type ReactNode } from "react";
import { PencilSimple } from "@phosphor-icons/react";
import { HUB_MACHINE_NAME_MAX, type HubMachineView } from "@navi/shared/hub";
import { selectAllOnFocus } from "../lib/selectAllOnFocus.ts";

/**
 * 「绑定本机」卡上一台电脑的名字：点它就地改，回车或点别处存，Esc 不改；清空就用回电脑自己的名字。没存成时输入框留着，
 * 写的字还在。旧 Hub 不会改名（没给 `reportedName`），只写出来。
 */
export function MachineName({ machine, label, tag, onRename }: {
  machine: HubMachineView;
  /** 一句话里怎么叫它（重名时带编号）。 */
  label: string;
  /** 重名时跟在名字后面的编号。 */
  tag: ReactNode;
  /** 存一下，存成了是 true。空串 = 用回电脑自己的名字。 */
  onRename: (machine: HubMachineView, name: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // 输入框收起时焦点回到名字上，键盘接着往下走；点了别处的不抢。
  const refocus = useRef(false);

  if (machine.reportedName === undefined) return <><b>{machine.name}</b>{tag}</>;

  if (draft === null) {
    return (
      <button
        ref={(node) => {
          if (!node || !refocus.current) return;
          refocus.current = false;
          node.focus();
        }}
        type="button"
        className="hub-machine-name"
        aria-label={`给「${label}」改名`}
        onClick={() => setDraft(machine.name)}
      >
        <b>{machine.name}</b>
        {tag}
        <PencilSimple size={13} aria-hidden="true" />
      </button>
    );
  }

  const close = (keyboard: boolean) => {
    refocus.current = keyboard;
    setDraft(null);
  };
  const commit = async (keyboard: boolean) => {
    if (saving) return;
    const name = draft.trim();
    if (name === machine.name) return close(keyboard);
    setSaving(true);
    const saved = await onRename(machine, name === machine.reportedName ? "" : name);
    setSaving(false);
    if (saved) close(keyboard);
  };

  return (
    <>
      <input
        className="hub-machine-name-input"
        aria-label={`「${label}」的名字`}
        autoFocus
        {...selectAllOnFocus}
        maxLength={HUB_MACHINE_NAME_MAX}
        placeholder={machine.reportedName}
        readOnly={saving}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => void commit(false)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") {
            event.preventDefault();
            void commit(true);
          }
          if (event.key === "Escape" && !saving) {
            event.preventDefault();
            close(true);
          }
        }}
      />
      {tag}
    </>
  );
}
