import { useEffect, useRef, useState } from "react";
import { botAvatarSeeds, type BotAvatar } from "@navi/shared/bot";
import { ArrowsClockwise, UploadSimple } from "@phosphor-icons/react";
import { api } from "../lib/api.ts";
import { botAvatarUrl } from "./botAvatar.ts";

// 挑头像（docs/bots.md §7「新建与设置」）：一组生成的脸里挑一张，可换一批，也可传一张自己的图。
// 生成的是 seed，前端按它画（botAvatar.ts）；上传的先进附件目录，记文件名。
//
// 上传在路上时表单不许提交（onPendingChange 告诉它），不然存下去的还是旧头像、传完的那张落到一个已经关掉的框里。
// 只认最后一次选择：传着的时候又点了别的、或者又传了一张，先前那次回来也不算数。

const BATCH = 8;
const sameAvatar = (a: BotAvatar, b: BotAvatar) => a.kind === b.kind && (a.kind === "seed" ? a.seed === (b as typeof a).seed : a.file === (b as typeof a).file);

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("读不了这个文件"));
    reader.readAsDataURL(file);
  });
}

export function BotAvatarPicker({ value, onChange, onPendingChange, notify }: {
  value: BotAvatar;
  onChange: (avatar: BotAvatar) => void;
  /** 有一次上传还在路上（表单据此先别提交）。 */
  onPendingChange: (pending: boolean) => void;
  notify: (message: string) => void;
}) {
  const [seeds, setSeeds] = useState(() => botAvatarSeeds(BATCH));
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  /** 第几次选择：每选一次加一，上传回来时对不上就作废。 */
  const choice = useRef(0);
  // 每次挂上都重新置 true：开发期 StrictMode 会挂 → 卸 → 再挂，只在卸时置 false 的话，第二次挂上之后它一直是
  // false，传完的那张永远落不下来、表单一直等着。
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const settle = () => {
    setUploading(false);
    onPendingChange(false);
  };
  const pick = (avatar: BotAvatar) => {
    choice.current += 1;
    if (uploading) settle();
    onChange(avatar);
  };
  // 当前这张（之前挑的、传的）排在最前面，换一批也不会把它换没了。
  const choices: BotAvatar[] = [value, ...seeds.map((seed): BotAvatar => ({ kind: "seed", seed })).filter((avatar) => !sameAvatar(avatar, value))];
  const upload = async (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) return notify("头像只收图片");
    const mine = ++choice.current;
    setUploading(true);
    onPendingChange(true);
    try {
      const result = await api.uploadFile(await readDataUrl(file), file.name);
      if (alive.current && mine === choice.current) onChange({ kind: "upload", file: result.id });
    } catch (reason) {
      if (alive.current && mine === choice.current) notify(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (alive.current && mine === choice.current) settle();
      if (fileInput.current) fileInput.current.value = "";
    }
  };
  return (
    <div className="bot-avatar-picker" role="radiogroup" aria-label="头像">
      {choices.map((avatar) => {
        const on = sameAvatar(avatar, value);
        return (
          <button key={avatar.kind === "seed" ? `s:${avatar.seed}` : `u:${avatar.file}`} type="button" role="radio" aria-checked={on}
            aria-label={on ? "当前头像" : "用这张"} className={`bot-avatar-choice${on ? " is-on" : ""}`} onClick={() => pick(avatar)}>
            <img src={botAvatarUrl(avatar)} alt="" draggable={false} />
          </button>
        );
      })}
      <button type="button" className="bot-avatar-choice bot-avatar-choice--tool" aria-label="换一批" onClick={() => setSeeds(botAvatarSeeds(BATCH))}>
        <ArrowsClockwise size={15} aria-hidden="true" />
      </button>
      <button type="button" className="bot-avatar-choice bot-avatar-choice--tool" aria-label="上传图片" disabled={uploading} onClick={() => fileInput.current?.click()}>
        <UploadSimple size={15} aria-hidden="true" />
      </button>
      <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml" hidden onChange={(event) => void upload(event.target.files?.[0])} />
    </div>
  );
}
