import { useRef } from "react";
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
// 三段胶囊连着点（智能体 → 模型 → 智能水平）会连发几次保存，一次一次排着发：并发发出去的话，
// 后发的先回来、先发的旧回执后到，界面会被改回旧的选择，下一次保存还会带着旧选择写回去。
// 排着发，回执也就按先后到，最后到的就是最新的。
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
  const queue = useRef<Promise<void>>(Promise.resolve());
  const save = (patch: Partial<AppSettings>) => {
    queue.current = queue.current.then(async () => {
      try {
        onSettings(await api.patchSettings(patch));
      } catch (error) {
        notify(error instanceof Error ? error.message : "回顾执行器没存上");
      }
    });
    return queue.current;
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
              value={settings.retroExecutorId}
              types={types}
              profiles={catalog.profiles}
              knownProfiles={catalog.profiles}
              fallbackType="claude"
              override={{ model: settings.retroModel, effort: settings.retroReasoningEffort }}
              disabled={loading || readOnly}
              unsetText="跟随 claude 的默认执行器"
              onUnset={() => void save({ retroExecutorId: "", retroModel: "", retroReasoningEffort: "" })}
              onChange={(value, override) => void save({
                retroExecutorId: profileIdOf(value),
                retroModel: override.model,
                retroReasoningEffort: override.effort,
              })}
              onEffortChange={(effort) => void save({ retroReasoningEffort: effort })}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
