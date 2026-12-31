import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentExecutorProfile, AgentType, DiscussionRounds } from "@navi/shared";
import { DISCUSSION_SIZE, discussionRoundsLabel } from "@navi/shared/discussion";
import { CaretDown, Plus, X } from "@phosphor-icons/react";
import { AgentIcon } from "../components/AgentIcon.tsx";
import { RunTargetPicker } from "../components/RunTargetPicker.tsx";
import { useDismissable } from "../lib/useDismissable.ts";
import { placementStyle, usePanelPlacement } from "../lib/usePanelPlacement.ts";
import { executorProfileFor, executorRunSummary } from "../lib/agentAvailability.ts";
import { useProviders } from "../lib/modelCatalog.ts";
import type { useReplyCall, DiscussionHost } from "./useReplyCall.ts";
import { discussPeople, nextRounds, type ReplyCall } from "./replyCall.ts";

type Calling = ReturnType<typeof useReplyCall>;

export function DiscussCapsule({ call, types, profiles, disabled, calling }: {
  call: ReplyCall;
  types: AgentType[];
  profiles: AgentExecutorProfile[];
  disabled: boolean;
  calling: Calling;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const providers = useProviders();
  const { editPerson, addPerson, discussionHold } = calling;
  const people = discussPeople(call);
  const multi = people.length > 1;
  const names = people.map((person) => person.agent).join("、");
  const describe = (target: DiscussionHost) => {
    const profile = executorProfileFor(target, profiles);
    const provider = profile?.providerId ? providers.find((item) => item.id === profile.providerId)?.name ?? profile.name : "官方";
    const { model } = executorRunSummary(target, profiles, target, providers);
    return `${provider} · ${model || "默认模型"}`;
  };
  const details = people.map((person) => describe({ ...person, agentType: person.agent }));
  const repeated = multi && people[0]!.agent === people[1]!.agent;
  useDismissable({ enabled: open, containerRef: panelRef, restoreFocusRef: triggerRef, onClose: () => setOpen(false) });
  const place = usePanelPlacement(triggerRef, panelRef, { minWidth: 396, minHeight: 120, enabled: open });
  useEffect(() => {
    if (disabled) setOpen(false);
    else if (open) panelRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [open, disabled, people.length]);

  const who = (
    <button ref={triggerRef} type="button" className="run-target-seg run-target-seg--agent"
      disabled={disabled} aria-haspopup="dialog" aria-expanded={open}
      aria-label={`和谁讨论：${names}；${details.join("、")}`}
      onClick={() => setOpen((value) => !value)}>
      <AgentIcon agent={call.target.agent} size={12} />
      <b>{repeated ? details.join("、") : names}</b>
      {!multi && <><Plus size={11} /><span>选另一方</span></>}
      <CaretDown size={9} weight="bold" className="run-target-caret" aria-hidden="true" />
    </button>
  );
  const rounds = <DiscussRoundsSegment rounds={call.rounds} disabled={disabled} onChange={calling.setRounds} />;
  const label = `一起讨论的智能体：${names}`;
  return <>
    <div className="run-target-picker is-chip is-highlight" role="group" aria-label={label}>{who}{rounds}</div>
    {open && createPortal(
      <div ref={panelRef} className="discuss-people-menu" role="dialog" aria-label="和谁讨论" style={placementStyle(place)}>
        {people.map((person, index) => (
          <div key={index} className="discuss-guest">
            <RunTargetPicker types={types} profiles={profiles} label={`参与者 ${index + 1}：${person.agent}`}
              selection={{ agentType: person.agent, executorId: person.executorId }} showProvider
              model={person.model} effort={person.reasoningEffort ?? ""} disabled={disabled}
              onCommit={(next) => editPerson(index, {
                ...next, reasoningEffort: person.agent === next.agent && person.executorId === next.executorId && person.model === next.model ? person.reasoningEffort : null,
              })}
              onEffortChange={(effort) => editPerson(index, { ...person, reasoningEffort: effort || null })} />
            {multi && <button type="button" aria-label={`移除参与者 ${index + 1}：${person.agent}`} disabled={disabled}
              onClick={() => editPerson(index, null)}><X size={13} /></button>}
          </div>
        ))}
        {multi && discussionHold && <p role="status">{discussionHold}</p>}
        {people.length < DISCUSSION_SIZE && <div className="discuss-add">
          {types.map((agent) => (
            <button key={agent} type="button" disabled={disabled} aria-label={`添加 ${agent}`} onClick={() => addPerson(agent)}>
              <Plus size={11} /><AgentIcon agent={agent} size={13} />{agent}
            </button>
          ))}
        </div>}
      </div>,
      document.body,
    )}
  </>;
}

/** 「几轮」那一段：1 轮 / 2 轮 / 3 轮 / 谈拢为止，点一下换下一档。 */
function DiscussRoundsSegment({ rounds, disabled, onChange }: {
  rounds: DiscussionRounds;
  disabled: boolean;
  onChange: (rounds: DiscussionRounds) => void;
}) {
  const next = nextRounds(rounds);
  return (
    <button
      type="button"
      className="run-target-seg run-target-seg--tail discuss-rounds"
      disabled={disabled}
      aria-label={`来回几轮：${discussionRoundsLabel(rounds)}；点击改成${discussionRoundsLabel(next)}`}
      onClick={() => onChange(next)}
    ><span>{discussionRoundsLabel(rounds)}</span></button>
  );
}
