import { useRef, useState } from "react";
import type { RetroMode, RetroStatus } from "@navi/shared/retro";
import { CheckCircle, WarningCircle } from "@phosphor-icons/react";
import { useIsInstanceAdmin, useIsMultiUser } from "../auth/authContext.ts";
import { HoverTip, useHoverTip } from "../components/HoverTip.tsx";
import { useDismissable } from "../lib/useDismissable.ts";
import { RETRO_MODE_CHOICES } from "./retroModes.ts";
import { chooseRetroMode, useRetroMode } from "./useRetroMode.ts";

// 整理进度，挤在工具栏最右边、不占行。点它弹出整理档位（三档，见 retroModes.ts）和换执行器的入口，所以哪怕全都
// 整理完了也留一颗：一个淡淡的勾，指上去才说「整理都跟上了」—— 想在新回合进来之前先暂停，得有地方点。
// 几种情形各说各的，不拿一个顶替另一个：
//   刚切了档、正在跑的这一批是新档位不做的活（stopping）  会跳的点 +「做完这一批就暂停」—— 不强停，跑完就停；
//   正在跑（activity）         会跳的点 +「正在整理 N 个回合」，N 只数正在整理的那一批，排着的另说；收口一次收一天、
//                              不数回合，写「正在收口」—— 暂停时用户自己点的重整也一样；
//   暂停（mode = paused）      不跳的灰点 +「整理已暂停」，常驻：刷新之后也看得出是自己停的，不是坏了；
//   上次没成（lastError）      「整理没成」+ 原因 —— 排着的回合再多也不能把它盖住，失败时那些回合恰恰还排着；
//   排着没开始（pending）       不跳：「N 个回合等着整理」（等任务空闲、或者失败后在退避）；
//   只整理新的（mode = live）   很淡的「只整理新的」：补历史停着，别让人以为它坏了；
//   历史没补完（backlog）       不跳：「历史还剩 N 个回合」。
// 另外，页面上的内容最近一次没刷新上（之前读到过），也在这里说一声：眼下看的是旧的。
// 整理进度一次都没读到过（status 是 null）而读取失败了，也要说：不然看着像「没在整理、也没出错」。
export function RetroProgress({ status, statusError, stale, onSettings, notify }: {
  status: RetroStatus | null;
  statusError: string | null;
  stale: string | null;
  onSettings: () => void;
  notify: (message: string) => void;
}) {
  return (
    <>
      {stale && <Hint tone="warn" label="没刷新上" tip={`${stale}。眼下是上次读到的，会自己再试`} />}
      {status
        ? <ModeControl status={status} onSettings={onSettings} notify={notify} />
        : statusError && <Hint tone="warn" label="进度没读到" tip={`整理进度读取失败：${statusError}。会自己再试`} />}
    </>
  );
}

type Tone = "busy" | "warn" | "paused" | "quiet";
type Look = { tone?: Tone; label: string; tip: string };

function look(status: RetroStatus, mode: RetroMode): Look | null {
  // pending 含正在整理的那一批（服务端口径），排着没开始的是差额。
  const queued = Math.max(status.pending - status.working, 0);
  const history = status.backlog > 0 ? `历史还剩 ${status.backlog} 个回合` : "";
  // stopping 是服务端按它那一档算的：刚点了别的档、状态还没追上时不用它，免得说出跟刚点的相反的停法。
  if (status.stopping && status.mode === mode) {
    return { tone: "busy", label: mode === "paused" ? "做完这一批就暂停" : "补完这一批历史就停", tip: "正在跑的这一批不强停，做完就按新的档位来" };
  }
  if (status.activity) {
    const more = [queued > 0 ? `之后还有 ${queued} 个回合` : "", history].filter(Boolean).join("，");
    const label = status.working > 0 ? `正在整理 ${status.working} 个回合` : "正在收口";
    return { tone: "busy", label, tip: `${more ? `${more}。` : ""}整理在后台做，可以先看已经整理好的` };
  }
  if (mode === "paused") {
    const waiting = [status.pending > 0 ? `${status.pending} 个回合等着整理` : "", history].filter(Boolean).join("，");
    return { tone: "paused", label: "整理已暂停", tip: `${waiting ? `${waiting}。` : ""}重新打开后照常补上` };
  }
  if (status.lastError) {
    const waiting = [status.pending > 0 ? `${status.pending} 个回合等着重试` : "", history].filter(Boolean).join("，");
    return { tone: "warn", label: "整理没成", tip: `上次整理没成：${status.lastError}${waiting ? `（${waiting}）` : ""}` };
  }
  if (status.pending > 0) return { label: `${status.pending} 个回合等着整理`, tip: history ? `任务空闲一会儿就整理；${history}` : "任务空闲一会儿就整理" };
  if (mode === "live") return { tone: "quiet", label: "只整理新的", tip: history ? `新回合照常整理，补历史停着（${history}）` : "新回合照常整理，补历史停着" };
  if (history) return { label: history, tip: "以前的回合在后台慢慢补，补完就没有这一句" };
  return null;
}

function ModeControl({ status, onSettings, notify }: { status: RetroStatus; onSettings: () => void; notify: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useDismissable({ enabled: open, containerRef: box, restoreFocusRef: trigger, onClose: () => setOpen(false) });
  const tip = useHoverTip();
  // 整理是这台 Navi 自己在后台做的（实例面），多人模式下只有实例管理员能改；真正的闸在服务端。
  const isMulti = useIsMultiUser();
  const isAdmin = useIsInstanceAdmin();
  const readOnly = isMulti && !isAdmin;
  // 档位以设置为准（含还在排队的选择，lib/retroMode.ts），设置还没读到时先用整理状态里带的那一档。
  const setting = useRetroMode();
  const mode = setting.mode ?? status.mode;
  const pick = (next: RetroMode) => {
    setOpen(false);
    void chooseRetroMode(next, notify);
  };
  const view = look(status, mode);
  const tipText = view?.tip ?? "整理都跟上了";
  return (
    <>
      {setting.stale && <Hint tone="warn" label="档位没刷新上" tip={`整理档位读取失败：${setting.stale}。眼下是上次读到的，会自己再试`} />}
      <div className="retro-progress-box" ref={box}>
        <button
          ref={trigger}
          type="button"
          className={view
            ? `retro-progress${view.tone ? ` is-${view.tone}` : ""}${open ? " is-open" : ""}`
            : `retro-tool is-icon${open ? " is-on" : ""}`}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={view ? `${view.label}：${view.tip}` : `${tipText}，点开切整理档位`}
          {...tip.anchorProps}
          onClick={() => { tip.hide(); setOpen((value) => !value); }}
        >
          {view ? (
            <>
              {(view.tone === "busy" || view.tone === "paused") && <i aria-hidden="true" />}
              {view.tone === "warn" && <WarningCircle size={14} aria-hidden="true" />}
              {view.label}
            </>
          ) : <CheckCircle size={14} aria-hidden="true" />}
        </button>
        {!open && <HoverTip at={tip.at}>{tipText}</HoverTip>}
        {open && (
          <div className="retro-menu retro-mode-menu" role="menu" aria-label="后台整理">
            {RETRO_MODE_CHOICES.map(({ value, label }) => (
              <button key={value} type="button" role="menuitemradio" aria-checked={mode === value} className={mode === value ? "is-checked" : ""} disabled={readOnly} onClick={() => pick(value)}>
                <span className="retro-radio" aria-hidden="true" />
                <span className="retro-menu-name">{label}</span>
                {value === "all" && status.backlog > 0 && <span className="retro-menu-n">还剩 {status.backlog.toLocaleString()} 个</span>}
              </button>
            ))}
            {readOnly && <p className="retro-menu-note">只有实例管理员能改</p>}
            {status.lastError && <p className="retro-menu-note is-warn">上次没成：{status.lastError}</p>}
            <hr />
            <button type="button" role="menuitem" onClick={() => { setOpen(false); onSettings(); }}>
              <span className="retro-menu-name">换整理用的执行器</span>
            </button>
          </div>
        )}
      </div>
    </>
  );
}

function Hint({ tone, label, tip: text }: { tone: Tone; label: string; tip: string }) {
  const tip = useHoverTip();
  return (
    <>
      <span className={`retro-progress is-${tone}`} role="status" aria-label={`${label}：${text}`} tabIndex={0} {...tip.anchorProps}>
        {tone === "warn" && <WarningCircle size={14} aria-hidden="true" />}
        {label}
      </span>
      <HoverTip at={tip.at}>{text}</HoverTip>
    </>
  );
}
