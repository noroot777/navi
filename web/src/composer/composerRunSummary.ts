import { reasoningEffortLabel } from "@navi/shared/cli-presets";
import type { AgentExecutorProfile, LlmProvider } from "@navi/shared";
import { executorProfileFor, executorRunSummary, type ExecutorSelection } from "../lib/agentAvailability.ts";

export type ComposerRunSummary = {
  executor: string;
  provider: string;
  model: string;
  effort: string;
};

export function composerRunSummary(
  target: ExecutorSelection & { model: string | null; reasoningEffort: string | null },
  profiles: AgentExecutorProfile[],
  providers: LlmProvider[],
  defaultModel: string | null = null,
): ComposerRunSummary {
  const profile = executorProfileFor(target, profiles);
  const provider = profile?.providerId
    ? providers.find((candidate) => candidate.id === profile.providerId)
    : null;
  const run = executorRunSummary(target, profiles, { model: target.model, effort: target.reasoningEffort }, providers);
  return {
    executor: profile?.name || target.agentType,
    provider: profile?.providerId ? provider?.name || profile.providerId : "CLI 官方账号",
    model: run.model || defaultModel || "CLI 默认模型",
    effort: reasoningEffortLabel(run.effort || "CLI 默认档位"),
  };
}
