import { useMemo, useState } from "react";
import type { Project } from "@navi/shared";
import type { DispatchRunTarget } from "@navi/shared/dispatch-target";
import { botAgentTypes, BOT_NAME_MAX, BOT_PERSONA_MAX, type BotAvatar, type BotPatchInput, type BotView } from "@navi/shared/bot";
import { GearSix, Trash } from "@phosphor-icons/react";
import { ExecutorPickerField } from "../composer/ExecutorPickerField.tsx";
import { api } from "../lib/api.ts";
import { executorValue, parseExecutorValue, registeredAgentTypes } from "../lib/agentAvailability.ts";
import { useHostInfo } from "../lib/useHostInfo.ts";
import { ConfirmDialog } from "../task-detail/ConfirmDialog.tsx";
import { useExecutorCatalog } from "../workflow/executorCatalog.ts";
import { BotAvatarPicker } from "./BotAvatarPicker.tsx";

// Bot 设置（docs/bots.md §7）：名字、头像、人设、自身执行器、派活默认执行器、可见项目、暂停、删除。
// 自身执行器跟回复框那颗胶囊是同一份值（对话任务上的那几列）；保存只发改过的字段。

type Run = { profile: string; model: string; effort: string };
type Target = { agentType: DispatchRunTarget["agentType"] | null; executorId: string | null; model: string | null; reasoningEffort: string | null };
const NO_RUN: Run = { profile: "", model: "", effort: "" };
const runOf = (target: Target | null): Run => target?.agentType
  ? { profile: executorValue({ agentType: target.agentType, executorId: target.executorId }), model: target.model ?? "", effort: target.reasoningEffort ?? "" }
  : NO_RUN;
const sameRun = (a: Run, b: Run) => a.profile === b.profile && a.model === b.model && a.effort === b.effort;
const sameIds = (a: string[] | null, b: string[] | null) => a === b || (!!a && !!b && a.length === b.length && a.every((id) => b.includes(id)));

export function BotSettingsDialog({ bot, projects, onClose, onSaved, onDeleted, notify }: {
  bot: BotView;
  projects: Project[];
  onClose: () => void;
  onSaved: (bot: BotView) => void;
  onDeleted: (botId: string) => void;
  notify: (message: string) => void;
}) {
  const { profiles } = useExecutorCatalog();
  // 草稿起头的那一份就是比对的基线：只发人动过的字段。拿持续更新的 props 比的话，另一页刚改的执行器、可见项目一到，
  // 这边没碰过的旧草稿就成了「改动」，只改个名字也会把它们改回去。
  const [base] = useState(bot);
  const [uploading, setUploading] = useState(false);
  const [name, setName] = useState(bot.name);
  const [avatar, setAvatar] = useState<BotAvatar>(bot.avatar);
  const [persona, setPersona] = useState(bot.persona);
  const [own, setOwn] = useState(() => runOf(bot.executor));
  const [dispatch, setDispatch] = useState(() => runOf(bot.dispatchTarget));
  const [visible, setVisible] = useState<string[] | null>(bot.visibleProjectIds);
  const [paused, setPaused] = useState(bot.paused);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const types = registeredAgentTypes(profiles);
  const usable = botAgentTypes(useHostInfo()?.platform);
  const ownProfiles = useMemo(() => profiles.filter((profile) => usable.includes(profile.type)), [profiles, usable]);
  const ownTypes = types.filter((type) => usable.includes(type));
  const projectList = projects;

  const targetOf = (run: Run): DispatchRunTarget | null => {
    if (!run.profile) return null;
    const selection = parseExecutorValue(run.profile, profiles, { agentType: "claude", executorId: null });
    return { agentType: selection.agentType, executorId: selection.executorId, model: run.model || null, reasoningEffort: run.effort || null };
  };
  const patch = (): BotPatchInput => {
    const next: BotPatchInput = {};
    if (name.trim() !== base.name) next.name = name.trim();
    if (JSON.stringify(avatar) !== JSON.stringify(base.avatar)) next.avatar = avatar;
    if (persona.trim() !== base.persona) next.persona = persona.trim();
    if (!sameRun(own, runOf(base.executor))) next.executor = targetOf(own) ?? { agentType: null, executorId: null, model: null, reasoningEffort: null };
    if (!sameRun(dispatch, runOf(base.dispatchTarget))) next.dispatchTarget = targetOf(dispatch);
    if (!sameIds(visible, base.visibleProjectIds)) next.visibleProjectIds = visible;
    if (paused !== base.paused) next.paused = paused;
    return next;
  };
  const save = async () => {
    if (!name.trim() || busy || uploading) return;
    const changes = patch();
    if (!Object.keys(changes).length) return onClose();
    setBusy(true);
    try {
      onSaved(await api.patchBot(bot.id, changes));
      onClose();
    } catch (error) {
      notify(error instanceof Error ? error.message : "没存上");
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      await api.deleteBot(bot.id);
      onDeleted(bot.id);
    } catch (error) {
      notify(error instanceof Error ? error.message : "没删掉");
      setBusy(false);
    }
  };
  const toggleProject = (projectId: string, on: boolean) =>
    setVisible((current) => {
      const ids = current ?? projectList.map((project) => project.id);
      return on ? [...new Set([...ids, projectId])] : ids.filter((id) => id !== projectId);
    });

  return (
    <>
      <ConfirmDialog title={`${bot.name} 的设置`} message="" className="bot-dialog bot-settings" icon={<GearSix size={19} weight="duotone" />}
        confirmLabel="保存" confirmDisabled={!name.trim() || uploading} busy={busy} onClose={onClose} onConfirm={() => void save()}>
        <div className="quick-create-fields bot-form">
          <BotAvatarPicker value={avatar} onChange={setAvatar} onPendingChange={setUploading} notify={notify} />
          <label><span>名字</span><input maxLength={BOT_NAME_MAX} value={name} onChange={(event) => setName(event.target.value)} /></label>
          <label>
            <span>人设<em className="bot-form-count">{persona.length}/{BOT_PERSONA_MAX}</em></span>
            <textarea className="bot-persona-input" rows={4} maxLength={BOT_PERSONA_MAX} value={persona} onChange={(event) => setPersona(event.target.value)} />
          </label>
          <ExecutorPickerField label="它自己用" value={own.profile} types={ownTypes} profiles={ownProfiles} knownProfiles={profiles}
            fallbackType="claude" override={own} unsetText="默认执行器" onUnset={() => setOwn(NO_RUN)}
            onChange={(profile, override) => setOwn({ profile, ...override })} onEffortChange={(effort) => setOwn((current) => ({ ...current, effort }))} />
          <ExecutorPickerField label="派出去的任务交给" value={dispatch.profile} types={types} profiles={profiles} knownProfiles={profiles}
            fallbackType="claude" override={dispatch} unsetText="目标项目的默认执行器" onUnset={() => setDispatch(NO_RUN)}
            onChange={(profile, override) => setDispatch({ profile, ...override })} onEffortChange={(effort) => setDispatch((current) => ({ ...current, effort }))} />
          <fieldset className="bot-projects">
            <legend>能看到的项目</legend>
            <label className="bot-check">
              <input type="checkbox" checked={visible === null} onChange={(event) => setVisible(event.target.checked ? null : projectList.map((project) => project.id))} />
              全部（含以后新建的）
            </label>
            {visible !== null && (
              <div className="bot-projects-list">
                {projectList.map((project) => (
                  <label key={project.id} className="bot-check">
                    <input type="checkbox" checked={visible.includes(project.id)} onChange={(event) => toggleProject(project.id, event.target.checked)} />
                    {project.name}
                  </label>
                ))}
              </div>
            )}
          </fieldset>
          <label className="bot-check">
            <input type="checkbox" checked={paused} onChange={(event) => setPaused(event.target.checked)} />
            暂停<small>定时到点不跑，派出的任务有了结果也先不叫醒它；你说的话照常回</small>
          </label>
          <button type="button" className="bot-text-button is-danger bot-delete" disabled={busy} onClick={() => setConfirmDelete(true)}>
            <Trash size={13} aria-hidden="true" />删除这个 Bot
          </button>
        </div>
      </ConfirmDialog>
      {confirmDelete && (
        <ConfirmDialog danger title={`删除 ${bot.name}？`} confirmLabel="删除" busy={busy} onClose={() => setConfirmDelete(false)} onConfirm={() => void remove()}
          message={`会删掉和它的整段对话、它的记忆、定时和派活记录，删了找不回来。它派出去的任务都留着，任务页上的来源会变灰。`} />
      )}
    </>
  );
}
