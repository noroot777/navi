import { useEffect, useState, type ReactNode } from "react";
import type { FreeReviewDisputeResolution, Task } from "@navi/shared";
import { REVIEW_ADVICE_CONCLUSION_LABELS, type ReviewAdvice, type ReviewAdvisorSetting } from "@navi/shared/review-advice";
import { Compass } from "@phosphor-icons/react";
import type { IconMenuItem } from "../components/IconMenu.tsx";
import { api, type FreeWorkflowApiState } from "../lib/api.ts";
import { ApiError } from "../lib/apiClient.ts";
import { focusReplyInput } from "../task-detail/replyQuote.ts";
import type { ReplyOverride } from "../task-detail/replyOverride.ts";
import { ReplyDockRow, ReplyDockSend } from "../task-detail/ReplyDock.tsx";
import { AdviceChoiceTable } from "./AdviceChoiceTable.tsx";
import { AdviceMark } from "./AdviceMark.tsx";
import {
  adviceRequestBlocker, adviceRequestable, askingAdvice, carriedNote, overturnAction, overturnResolutions, runningAdvice,
} from "./adviceModel.ts";
import { openAdviceRequest, setAdviceDraft, submitAdviceDraft, useAdviceDraft, type AdviceDraft } from "./adviceDockStore.ts";
import { RESOLUTIONS, choiceTip, resolvedText } from "./disputeCopy.ts";
import { rulingContext } from "./disputeRuling.ts";
import { reviewLocked } from "./freeReviewCopy.ts";
import { openReviewerSettings } from "./openReviewerSettings.ts";

const GONE: Record<AdviceDraft["kind"], string> = {
  choose: "这道题已经不等你定了",
  overturn: "这个判断已经不能推翻了",
  request: "现在不能请顾问",
};

/** 框顶那一块的骨架：一句话，后面跟几颗小字键；下面是要选的东西和没成时的那句错。`said` = 这一块是顾问说的，打上它的标记。 */
function AdviceHead({ said = false, text, keys, error, onEscape, children }: {
  said?: boolean;
  text: string;
  keys?: ReactNode;
  error?: string | null;
  onEscape: () => void;
  children?: ReactNode;
}) {
  return (
    <div className={`reply-dock advice-dock${said ? " is-said" : ""}`} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); onEscape(); } }}>
      <p className="ruling-lead">{said && <AdviceMark />}<span>{text}</span>{keys}</p>
      {children}
      {error && <p className="reply-dock-error" role="alert">{error}</p>}
    </div>
  );
}

/**
 * 顾问借用回复框的三件事（借法同裁定那一行，见 replyOverride）：
 *
 * - **要用户拍板时**：框顶是顾问要定的那件事和它摆的几个选项，每个只写你会看到什么、会失去什么；推荐哪个、为什么
 *   写在下面一句，后面一颗「按推荐的来」按了就算。点一个选项 = 选中它，框里可以补一句，发送键写着这一按；「自己写」
 *   = 都不是。什么都没选时框照常发普通消息——正打着字时题来了，回车不会替你选。看驳回的那一种「自己写」退回平常的
 *   裁定那一行（让它接着改 / 不用改了 / 让双方辩论），一颗键再回来。
 * - **推翻**：看驳回的选改成哪一档，其余的写一句希望怎么做，执行者照那句改。
 * - **请它看方向**：写不写哪里不满意都行。
 *
 * `ruling` 是平常的裁定那一行；顾问在看的时候它不出（服务端这时候不收裁定），有它的选项时让位。
 */
export function useAdviceDock({ task, state, ruling, notify, onChanged, reload, openRecord }: {
  task: Task;
  state: FreeWorkflowApiState | null;
  ruling: ReplyOverride | undefined;
  notify: (message: string) => void;
  onChanged: (state: FreeWorkflowApiState) => void;
  reload: () => Promise<unknown>;
  /** 左侧抽屉里读这一次的全文。 */
  openRecord: (advice: ReviewAdvice) => void;
}): { override: ReplyOverride | undefined; requestItem: IconMenuItem | null } {
  const { draft, submitting: busy, failure } = useAdviceDraft(task.id);
  const locked = reviewLocked(task);
  const asking = locked ? null : askingAdvice(state?.advices);
  const overturning = draft?.kind === "overturn" ? state?.advices.find((advice) => advice.id === draft.adviceId) ?? null : null;
  const overturnable = overturning ? overturnAction(overturning, state?.reviews, task) : null;
  const requesting = draft?.kind === "request" && !locked && adviceRequestable(task);
  // 说的那件事已经不在了（别处定过了、任务换了问题、顾问已经在看）：不落到别的事上。写过字的留在框里说清楚，由他
  // 自己收掉；没写过的跟着走掉。
  const stale = !!state && !!draft && !busy && (draft.kind === "choose" ? draft.adviceId !== asking?.id
    : draft.kind === "overturn" ? !overturnable : !requesting || !!runningAdvice(state.advices));
  // 看驳回的「自己写」写在裁定那一行里，这里的字不是要发的。
  const unsent = stale && !!draft?.note.trim() && !(draft.kind === "choose" && draft.pick === "own"
    && state?.advices.find((advice) => advice.id === draft.adviceId)?.trigger === "dispute");
  useEffect(() => { if (stale && !unsent) setAdviceDraft(task.id, null); }, [stale, unsent, task.id]);

  const blocked = adviceRequestBlocker(task, state);
  const requestItem: IconMenuItem | null = !locked && adviceRequestable(task) ? {
    label: "请顾问看方向", icon: <Compass size={15} />, blocked: !!blocked, testId: "ask-advisor",
    onPick: () => (blocked ? notify(blocked) : openAdviceRequest(task.id, carriedNote(state?.advices))),
  } : null;

  const close = () => {
    setAdviceDraft(task.id, null);
    focusReplyInput(task.id);
  };
  /** 交出去；没成时选的和写的都留着，说清楚哪儿没成。那道题已经不在了（409 stale）就重读一次。 */
  const deliver = (of: string, act: () => Promise<void>) => submitAdviceDraft(task.id, of, async () => {
    try {
      await act();
      return null;
    } catch (reason) {
      if (reason instanceof ApiError && (reason.body as { stale?: boolean } | null)?.stale) await reload();
      return reason instanceof Error ? reason.message : String(reason);
    }
  });
  const errorOf = (of: string) => (failure?.of === of ? failure.text : null);
  const input = (note: string, placeholder: string, write: (note: string) => void) =>
    ({ input: { value: note, placeholder, label: placeholder, readOnly: busy, onChange: write } });

  const advisor = useAdvisor(requesting, task.id);
  const result = (override: ReplyOverride | undefined) => ({ override, requestItem });

  if (unsent) {
    const gone = GONE[draft!.kind];
    return result({
      holdsQuestion: true,
      bare: true,
      head: <AdviceHead text={`${gone}，你写的没有发出去`} onEscape={close} keys={<button type="button" onClick={close}>丢掉</button>} />,
      take: { input: { value: draft!.note, placeholder: "", label: "没有发出去的话", readOnly: true, onChange: () => undefined } },
      send: <ReplyDockSend label="发送" busy={false} disabled reason={gone} onSend={() => undefined} />,
      submit: () => undefined,
      cancel: close,
    });
  }

  if (!stale && draft?.kind === "request" && requesting) {
    const missing = advisor === null;
    const submit = () => void (missing || blocked || deliver("request", async () => {
      onChanged((await api.requestAdvice(task.id, draft.note.trim() || null)).state);
    }));
    return result({
      holdsQuestion: true,
      bare: true,
      head: (
        <AdviceHead text={missing ? "还没有设顾问" : "请顾问看看方向对不对"} error={errorOf("request")} onEscape={close}
          keys={<>
            {missing && <button type="button" onClick={openReviewerSettings}>去设置</button>}
            <button type="button" disabled={busy} onClick={close}>取消</button>
          </>} />
      ),
      take: input(draft.note, "哪里不满意（选填）", (note) => setAdviceDraft(task.id, { ...draft, note })),
      send: <ReplyDockSend label="请顾问看" busy={busy} disabled={missing || !!blocked} reason={missing ? "还没有设顾问" : blocked} onSend={submit} />,
      submit,
      cancel: close,
    });
  }

  if (!stale && draft?.kind === "overturn" && overturning && overturnable) {
    const dispute = overturning.trigger === "dispute";
    const choices = dispute ? overturnResolutions(overturning, state?.reviews) : [];
    // 只有一档可改时不用再点一下。
    const resolution = draft.resolution ?? (choices.length === 1 ? choices[0]! : null);
    const note = draft.note.trim();
    const ready = dispute ? !!resolution : !!note;
    const submit = () => void (!ready || overturnable.blocked || deliver(overturning.id, async () => {
      onChanged(await api.overturnAdvice(task.id, overturning.id, { note: note || null, ...(dispute ? { resolution: resolution! } : {}) }));
      notify(dispute ? `已改成${RESOLUTIONS[resolution!].button}` : "已推翻，你的话交给执行者了");
    }));
    const lead = `推翻顾问的判断：${REVIEW_ADVICE_CONCLUSION_LABELS[overturning.conclusion!]}`;
    const cancelKey = <button type="button" disabled={busy} onClick={close}>取消</button>;
    return result({
      holdsQuestion: true,
      bare: true,
      head: dispute ? (
        <ReplyDockRow<FreeReviewDisputeResolution>
          label="改成什么"
          lead={<p className="ruling-lead"><span>{lead}</span>{cancelKey}</p>}
          choices={choices.map((item) => ({ id: item, label: RESOLUTIONS[item].button, tip: choiceTip(item, overturning.round ?? 1), held: overturnable.blocked ?? (busy ? "正在交，回来之前改不了" : null) }))}
          pressed={resolution}
          onPick={(next) => { setAdviceDraft(task.id, { ...draft, resolution: next }); focusReplyInput(task.id); }}
          onEscape={close}
          error={errorOf(overturning.id)}
        />
      ) : <AdviceHead text={lead} keys={cancelKey} error={errorOf(overturning.id)} onEscape={close} />,
      take: input(draft.note, dispute ? (resolution ? RESOLUTIONS[resolution].placeholder : "先选改成什么") : "写一句你希望怎么做，执行者照它改",
        (next) => setAdviceDraft(task.id, { ...draft, note: next })),
      send: <ReplyDockSend label="推翻" busy={busy} disabled={!ready || !!overturnable.blocked}
        reason={overturnable.blocked ?? (ready ? null : dispute ? "先选改成什么" : "先写一句你希望怎么做")} onSend={submit} />,
      submit,
      cancel: close,
    });
  }

  if (!asking) return result(runningAdvice(state?.advices) ? undefined : ruling);
  const question = asking.question!;
  const dispute = asking.trigger === "dispute";
  const chosen: Extract<AdviceDraft, { kind: "choose" }> = draft?.kind === "choose" && !stale ? draft : { kind: "choose", adviceId: asking.id, pick: null, note: "" };
  const update = (patch: Partial<typeof chosen>) => setAdviceDraft(task.id, { ...chosen, ...patch });
  // 看驳回的跟着裁定那一行的出没走：正在辩论时两样都不出。
  const context = dispute ? rulingContext(state?.reviews, task) : null;
  if (dispute && !context) return result(undefined);
  if (dispute && chosen.pick === "own") {
    return result(ruling && { ...ruling, head: <><p className="ruling-lead advice-back"><button type="button" onClick={() => update({ pick: null })}>看顾问给的选项</button></p>{ruling.head}</> });
  }
  const held = context?.blocked ?? null;
  const release = () => {
    update({ pick: null });
    focusReplyInput(task.id);
  };
  const pick = (next: number | "own") => {
    if (next === chosen.pick) return release();
    update({ pick: next });
    focusReplyInput(task.id);
  };
  const choose = (at: number, note: string) => void (held || deliver(asking.id, async () => {
    const choice = question.choices[at - 1]!;
    const answered = await api.chooseAdvice(task.id, asking.id, at, note || null);
    notify(dispute && choice.resolution ? resolvedText(choice.resolution, asking.round ?? 1, { repairError: answered.repairError ?? null }, !!note) : `已定：${choice.label}`);
    await reload();
  }));
  const note = chosen.note.trim();
  const own = chosen.pick === "own";
  const submit = () => {
    if (typeof chosen.pick === "number") return choose(chosen.pick, note);
    if (own && note) {
      void deliver(asking.id, async () => {
        await api.chooseAdvice(task.id, asking.id, null, note);
        notify("已按你说的告诉执行者");
        await reload();
      });
    }
  };
  return result({
    holdsQuestion: true,
    bare: true,
    head: (
      <AdviceHead said text={question.summary} error={errorOf(asking.id)} onEscape={release}
        keys={<button type="button" onClick={() => openRecord(asking)}>看依据</button>}>
        <AdviceChoiceTable question={question} pressed={typeof chosen.pick === "number" ? chosen.pick : null} held={busy || !!held} onPick={pick} />
        <div className="advice-pick">
          {held && <span>{held}</span>}
          <button type="button" className="reply-dock-key" aria-pressed={own} disabled={busy} onClick={() => pick("own")}>自己写</button>
          {chosen.pick === null && <button type="button" className="advice-pick-go" disabled={busy || !!held} onClick={() => choose(question.recommended, "")}>按推荐的来</button>}
        </div>
      </AdviceHead>
    ),
    take: chosen.pick === null ? null : input(chosen.note, own ? "写下你想要的做法" : "补一句（选填）", (next) => update({ note: next })),
    send: chosen.pick === null ? null : (
      <ReplyDockSend label={own ? "按我说的来" : chosen.pick === question.recommended ? "按推荐的来" : "就选这个"} busy={busy}
        disabled={!!held || (own && !note)} reason={held ?? (own && !note ? "先写下你想要的做法" : null)} onSend={submit} />
    ),
    submit,
    cancel: release,
  });
}

/** 设了谁当顾问：打开「请顾问看」时读一次。undefined = 还不知道（读不到也照样能按，服务端会说原因）；null = 没设。 */
function useAdvisor(enabled: boolean, taskId: string): ReviewAdvisorSetting | null | undefined {
  const [advisor, setAdvisor] = useState<ReviewAdvisorSetting | null | undefined>(undefined);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    api.reviewAdvisor().then((next) => { if (alive) setAdvisor(next.advisor); }, () => undefined);
    return () => { alive = false; setAdvisor(undefined); };
  }, [enabled, taskId]);
  return advisor;
}
