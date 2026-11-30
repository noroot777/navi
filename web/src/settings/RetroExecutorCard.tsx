import { useEffect, useRef, useState } from "react";
import type { AppSettings } from "@navi/shared";
import { ExecutorPickerField } from "../composer/ExecutorPickerField.tsx";
import { api } from "../lib/api.ts";
import { executorProfileFor, parseExecutorValue, registeredAgentTypes } from "../lib/agentAvailability.ts";
import { useExecutorCatalog } from "../workflow/executorCatalog.ts";
import "./retro-settings.css";

// 「工作回顾」后台整理用哪个执行器（服务端 retro/model.ts 解析）。选谁干活统一是那颗三段胶囊。
//
// 设置里只存执行器 id（retroExecutorId），所以胶囊上只点了智能体、没挑具体哪一个时，存这个智能体
// 当前的默认执行器 —— 存一个「类型」进去服务端认不得，会悄悄降级成 claude。
//
// 三段胶囊连着点（智能体 → 模型 → 智能水平）会连发几次保存，胶囊显示和每次保存都按本地草稿
// （draft）来，不按设置回执：改模型时要带上「当前的」智能水平，而刚点的那一下智能水平这时还没存回来，
// 拿回执里的就是旧的，会把刚选的覆盖掉。草稿每点一下当场更新，每次保存都把草稿的三样整份发出去，
// 一次一次排着发（回执按先后到）。全部存完后草稿对齐服务端确认过的那份：都成了就是最后一次的选择，
// 中间有没存上的就退回最后一次存成的值，并提示没存上。没在存的时候，设置从别处变了，草稿跟着变。
type RetroDraft = { executorId: string; model: string; effort: string };
const draftOf = (settings: AppSettings): RetroDraft => ({
  executorId: settings.retroExecutorId,
  model: settings.retroModel,
  effort: settings.retroReasoningEffort,
});

export function RetroExecutorCard({ settings, loading, readOnly, onSettings, notify }: {
  settings: AppSettings;
  loading: boolean;
  /** 整理是这台 Navi 自己在后台做的（实例面），多人模式下只有实例管理员能改。 */
  readOnly: boolean;
  onSettings: (next: AppSettings) => void;
  notify: (message: string) => void;
}) {
  const catalog = useExecutorCatalog();
  const types = registeredAgentTypes(catalog.profiles);
  const [draft, setDraft] = useState(() => draftOf(settings));
  const latest = useRef(draft);
  const confirmed = useRef(draft);
  const pending = useRef(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    if (pending.current > 0) return;
    const next = draftOf(settings);
    confirmed.current = next;
    latest.current = next;
    setDraft(next);
  }, [settings]);
  const edit = (patch: Partial<RetroDraft>) => {
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setDraft(next);
    pending.current += 1;
    queue.current = queue.current.then(async () => {
      try {
        const saved = await api.patchSettings({ retroExecutorId: next.executorId, retroModel: next.model, retroReasoningEffort: next.effort });
        confirmed.current = draftOf(saved);
        onSettings(saved);
      } catch (error) {
        notify(error instanceof Error ? `回顾执行器没存上：${error.message}` : "回顾执行器没存上");
      } finally {
        pending.current -= 1;
        if (pending.current === 0) {
          latest.current = confirmed.current;
          setDraft(confirmed.current);
        }
      }
    });
  };
  const profileIdOf = (value: string) => {
    const selection = parseExecutorValue(value, catalog.profiles, { agentType: "claude", executorId: null });
    return selection.executorId ?? executorProfileFor(selection, catalog.profiles)?.id ?? "";
  };
  return (
    <section className="settings-section" data-settings-anchor="retro">
      <h2>工作回顾</h2>
      <div className="settings-card">
        <div className="settings-row">
          <div>
            <b>回顾由谁整理</b>
            <small>
              任务回合收尾后，后台用它把做过的事按「事」整理进工作回顾。不需要工具，挑个快一点的就行
              {readOnly && <><br />这是整台机器的后台行为，只有实例管理员能改。</>}
            </small>
          </div>
          <div className="retro-executor-field">
            <ExecutorPickerField
              label="回顾由谁整理"
              value={draft.executorId}
              types={types}
              profiles={catalog.profiles}
              knownProfiles={catalog.profiles}
              fallbackType="claude"
              override={{ model: draft.model, effort: draft.effort }}
              disabled={loading || readOnly}
              unsetText="跟随 claude 的默认执行器"
              onUnset={() => edit({ executorId: "", model: "", effort: "" })}
              onChange={(value, override) => edit({ executorId: profileIdOf(value), model: override.model, effort: override.effort })}
              onEffortChange={(effort) => edit({ effort })}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
