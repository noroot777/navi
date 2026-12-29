import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentExecutorProfile } from "@navi/shared";
import { Button } from "../components/ui.tsx";
import { ExecutorPickerField } from "../composer/ExecutorPickerField.tsx";
import { executorValue, parseExecutorValue, registeredAgentTypes } from "../lib/agentAvailability.ts";
import { api } from "../lib/api.ts";
import type { ReviewAdvisorInput } from "../lib/apiAdvice.ts";

// 三段胶囊连着点会连发几次保存，每次都是整份：按点的先后一笔一笔发，后点的不会被先点的盖回去。队列放在模块里，
// 离开设置页再回来，新挂上的这一行等在途的都落地才读。
let saving: Promise<unknown> = Promise.resolve();

/**
 * 设置 → 审查者 → 顾问：同一个问题反复修不好、执行者不认审查意见时，先由它判断方向（shared/src/review-advice.ts）。
 * 改了就存；「不请顾问」= 完全照没有顾问的流程走。
 */
export function ReviewAdvisorSettings({ profiles, notify }: {
  profiles: AgentExecutorProfile[];
  notify: (message: string) => void;
}) {
  // undefined = 还没读到；null = 没设。
  const [advisor, setAdvisor] = useState<ReviewAdvisorInput | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const latest = useRef(advisor);
  const alive = useRef(true);
  const show = (next: ReviewAdvisorInput | null) => {
    latest.current = next;
    setAdvisor(next);
  };

  const load = useCallback(async () => {
    setFailed(false);
    await saving;
    try {
      const { advisor: current } = await api.reviewAdvisor();
      if (alive.current) show(current);
    } catch {
      if (alive.current) setFailed(true);
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    void load();
    return () => { alive.current = false; };
  }, [load]);

  const save = (next: ReviewAdvisorInput | null) => {
    show(next);
    const mine = saving.then(() => next ? api.saveReviewAdvisor(next) : api.clearReviewAdvisor()).then(
      () => undefined,
      (error: unknown) => {
        notify(`顾问没存上：${error instanceof Error ? error.message : String(error)}`);
        // 没存上就回到服务端那一份；后面还排着别的选择时由那一笔说了算。
        if (saving === mine && alive.current) void load();
      },
    );
    saving = mine;
  };
  const edit = (patch: Partial<ReviewAdvisorInput>) => {
    if (latest.current) save({ ...latest.current, ...patch });
  };

  return (
    <section className="settings-section" data-settings-anchor="advisor">
      <h2>顾问</h2>
      <div className="settings-card">
        <div className="settings-row settings-item">
          <div>
            <b>先由谁判断方向</b>
            <small>同一个问题反复修不好、或执行者不认审查意见时请它</small>
          </div>
          {failed ? <Button variant="ghost" onClick={() => void load()}>没读到，重试</Button> : (
            <div className="settings-row-picker">
              <ExecutorPickerField
                label="顾问"
                value={advisor ? executorValue(advisor) : ""}
                types={registeredAgentTypes(profiles)}
                profiles={profiles}
                knownProfiles={profiles}
                fallbackType="codex"
                override={{ model: advisor?.model, effort: advisor?.reasoningEffort }}
                disabled={advisor === undefined}
                unsetText={advisor === undefined ? "正在读取…" : "不请顾问"}
                onUnset={() => save(null)}
                onChange={(value, override) => save({
                  ...parseExecutorValue(value, profiles, { agentType: "codex", executorId: null }),
                  model: override.model || null,
                  reasoningEffort: override.effort || null,
                })}
                onEffortChange={(effort) => edit({ reasoningEffort: effort || null })}
              />
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
