import { useState } from "react";
import type { LlmProvider } from "@navi/shared";
import { Plus } from "@phosphor-icons/react";
import { StatusChip } from "../components/ui.tsx";
import { protocolLabel } from "../settings/agentProviderRules.ts";
import { ProviderForm } from "../settings/ProvidersSection.tsx";

/**
 * 第一站:模型从哪儿来。
 *
 * 表单本体直接用设置页那一份(`ProvidersSection.tsx` 导出的 `ProviderForm`):协议、
 * BaseURL、Key、模型目录、1M 声明之间的联动规则只该有一处实现。
 *
 * 这一站**可以空着过**,而且多数人就该空着过 —— CLI 自己的订阅账号是出厂路径。所以
 * 没有供应商时直接摊开表单(想填的人少一次点击),也就没有「取消」可言:不填就按底下的「跳过」。
 * 表单只问接通它必需的那几项(`essentials`),一屏放得下。
 */
export function ProviderStep({ providers, onChanged, notify }: {
  providers: LlmProvider[];
  onChanged: () => Promise<void>;
  notify: (message: string) => void;
}) {
  const [adding, setAdding] = useState(false);

  if (adding || !providers.length) {
    return (
      <ProviderForm
        essentials
        notify={notify}
        onCancel={providers.length ? () => setAdding(false) : undefined}
        onSaved={async () => {
          await onChanged();
          setAdding(false);
        }}
      />
    );
  }

  return (
    <ul className="onboarding-rows">
      {providers.map((provider) => (
        <li key={provider.id}>
          <div>
            <b>{provider.name}</b>
            <small>{protocolLabel(provider.protocol)} · {provider.baseUrl}</small>
          </div>
          <StatusChip tone={provider.hasKey ? "green" : "amber"}>
            {provider.hasKey ? "Key 已保存" : "缺少 Key"}
          </StatusChip>
        </li>
      ))}
      <li className="onboarding-rows-action">
        <button type="button" onClick={() => setAdding(true)}>
          <Plus size={14} aria-hidden="true" />
          添加供应商
        </button>
      </li>
    </ul>
  );
}
