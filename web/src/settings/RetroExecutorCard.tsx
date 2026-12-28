import { useEffect, useRef, useState } from "react";
import type { AppSettings } from "@navi/shared";
import { botAgentTypes } from "@navi/shared/bot";
import { ExecutorPickerField } from "../composer/ExecutorPickerField.tsx";
import { api } from "../lib/api.ts";
import { confirmedSettings, settingsWithPending, settingsWritesPending, settingsWritesSettled } from "../lib/settingsSync.ts";
import { executorProfileFor, parseExecutorValue, registeredAgentTypes } from "../lib/agentAvailability.ts";
import { useHostInfo } from "../lib/useHostInfo.ts";
import { useExecutorCatalog } from "../workflow/executorCatalog.ts";
import { RetroModeRow } from "./RetroModeRow.tsx";
import "./retro-settings.css";

// 「工作回顾」后台整理用哪个执行器（服务端 retro/model.ts 解析）。选谁干活统一是那颗三段胶囊。
//
// 设置里只存执行器 id（retroExecutorId），所以胶囊上只点了智能体、没挑具体哪一个时，存这个智能体
// 当前的默认执行器 —— 存一个「类型」进去服务端认不得，会悄悄降级成 claude。
//
// 三段胶囊连着点（智能体 → 模型 → 智能水平）会连发几次保存，胶囊显示和每次保存都按草稿（draft）来，
// 不按设置回执：改模型时要带上「当前的」智能水平，而刚点的那一下智能水平这时还没存回来，拿回执里的
// 就是旧的，会把刚选的覆盖掉。每点一下：草稿当场更新，草稿的三样整份**当场**交给 settingsSync 去存 ——
// 先后在那里按「点的先后」登记、同字段排着发，不在这张卡片里另排一条私有队列：卡片会随离开设置页
// 卸掉，它没发出去的那笔会排到回来后新卡片的选择后面，把用户最后选的覆盖回去。回来新挂上的卡片从
// 「确认过的 + 还在途的选择」起头（settingsWithPending），接着在途的那几下改。
//
// 这三样的写都落地了（包括上一张卡片留下的），草稿对齐服务端确认过的那份：都成了就是最后一次的选择；有没存上的，退回最后
// 一次存成的值并提示没存上。没在存的时候，设置从别处变了，草稿跟着变。
const RETRO_KEYS = ["retroExecutorId", "retroModel", "retroReasoningEffort"] as const;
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
  // 整理跟 Bot 用同一层沙箱，Windows 上能用的也就是那几个（服务端 toolless-cli.ts）。
  const platform = useHostInfo()?.platform;
  const usable = platform === "win32" ? catalog.profiles.filter((profile) => botAgentTypes(platform).includes(profile.type)) : catalog.profiles;
  const types = registeredAgentTypes(usable);
  const [draft, setDraft] = useState(() => draftOf(settingsWithPending(settings)));
  const latest = useRef(draft);
  const show = (next: RetroDraft) => {
    latest.current = next;
    setDraft(next);
  };
  const alive = useRef(true);
  // 设置层还没确认过任何一份时（没读到过），退回页面传进来的那份。
  const given = useRef(settings);
  given.current = settings;
  // 等这三样眼下排着的写都落地，再对齐确认值；落地前又有新的写排进来，就等那一笔自己收尾时再对齐。
  const settleWhenIdle = () => {
    void settingsWritesSettled(RETRO_KEYS).then(() => {
      if (alive.current && !settingsWritesPending(RETRO_KEYS)) show(draftOf(confirmedSettings() ?? given.current));
    });
  };
  useEffect(() => {
    alive.current = true;
    settleWhenIdle();
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (!settingsWritesPending(RETRO_KEYS)) show(draftOf(settings));
  }, [settings]);
  const edit = (patch: Partial<RetroDraft>) => {
    const next = { ...latest.current, ...patch };
    show(next);
    api.patchSettings({ retroExecutorId: next.executorId, retroModel: next.model, retroReasoningEffort: next.effort })
      .then(onSettings)
      .catch((error: unknown) => notify(error instanceof Error ? `回顾执行器没存上：${error.message}` : "回顾执行器没存上"))
      .finally(settleWhenIdle);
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
              profiles={usable}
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
        <RetroModeRow settings={settings} loading={loading} readOnly={readOnly} notify={notify} />
      </div>
    </section>
  );
}
