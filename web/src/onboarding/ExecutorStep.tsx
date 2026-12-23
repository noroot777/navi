import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentExecutorProfile, AgentType, LlmProvider } from "@navi/shared";
import { ArrowsClockwise, Check } from "@phosphor-icons/react";
import { NaviLoader } from "../brand/NaviLoader.tsx";
import { AgentIcon } from "../components/AgentIcon.tsx";
import { Button } from "../components/ui.tsx";
import { Dropdown, type DropdownOption } from "../components/Dropdown.tsx";
import { refreshAgentAvailability } from "../lib/agentAvailability.ts";
import { api, type DetectedCli } from "../lib/api.ts";
import { providersForAgent } from "../settings/agentProviderRules.ts";

/**
 * 第二站:谁来干活。
 *
 * **一家 CLI 一行,从没注册到注册好都是同一行**:右边那颗「注册」原地变成「已注册」,接得上
 * 供应商的再多一颗下拉。以前检测结果和注册出来的执行器是上下两张清单,同一家要说两遍,
 * 而且下面那张在屏外,注册完看不见。
 *
 * 比设置页多做的两件事:
 *
 *  · **进屏就自动检测一遍**。设置页那边要等用户按「检测本地智能体」是对的(他是专门
 *    去的);首次安装的人还不知道「执行器」和「本地 CLI」是一回事,摆一颗按钮在那儿
 *    等于让他先猜一次。
 *  · **把上一站加的供应商挂上去**。上一站填完 Key 却没有任何执行器用它,那一站就白走了;
 *    而真正会用到它的那一刻正是此刻。协议匹配规则与设置页共用 `providersForAgent`。
 */
export function ExecutorStep({ profiles, providers, onProfileAdded, onProfileChanged, notify }: {
  profiles: AgentExecutorProfile[];
  providers: LlmProvider[];
  onProfileAdded: (profile: AgentExecutorProfile) => void;
  onProfileChanged: (profile: AgentExecutorProfile) => void;
  notify: (message: string) => void;
}) {
  const [detecting, setDetecting] = useState(true);
  const [detectError, setDetectError] = useState("");
  const [detected, setDetected] = useState<DetectedCli[] | null>(null);
  const [registeringKey, setRegisteringKey] = useState<string | null>(null);
  // 在途的绑定**按执行器记**,不共用一个键:A 还没回来就去改 B,共用键会被 B 覆盖,
  // A 那一行提前恢复可点;任何一条的 finally 又会把另一行的忙状态一并清掉。
  const [bindingIds, setBindingIds] = useState<string[]>([]);
  // 每条执行器各自的请求代次:晚到的旧响应带着的是上一次选的那家供应商,写回界面
  // 等于把用户刚改的选择又改回去。
  const bindGen = useRef<Record<string, number>>({});

  const detect = useCallback(async () => {
    setDetecting(true);
    setDetectError("");
    try {
      setDetected(await api.detectClis());
      refreshAgentAvailability();
    } catch (error) {
      // 留在页面上而不是弹一下就走:这一屏没别的东西,提示一消失就只剩一片空白。
      setDetectError(error instanceof Error ? error.message : "本地 CLI 检测失败");
    } finally {
      setDetecting(false);
    }
  }, []);

  useEffect(() => { void detect(); }, [detect]);

  const register = async (cli: DetectedCli) => {
    if (!cli.type) return;
    // 门禁同时落在按钮和这里:只 disable 按钮的话,键盘/程序化触发照样把请求发出去,
    // 再拿回同一句话(与 AgentProfilesSection 同款理由)。
    if (cli.versionWarning) {
      notify(cli.versionWarning);
      return;
    }
    setRegisteringKey(cli.key);
    try {
      const created = await api.createAgent({
        type: cli.type,
        name: `${cli.type}@local`,
        isDefault: !profiles.some((row) => row.type === cli.type),
      });
      onProfileAdded(created);
      refreshAgentAvailability();
    } catch (error) {
      notify(error instanceof Error ? error.message : "注册失败");
    } finally {
      setRegisteringKey(null);
    }
  };

  const bind = async (profile: AgentExecutorProfile, providerId: string) => {
    const gen = (bindGen.current[profile.id] ?? 0) + 1;
    bindGen.current[profile.id] = gen;
    setBindingIds((current) => current.includes(profile.id) ? current : [...current, profile.id]);
    try {
      const updated = await api.patchAgent(profile.id, { providerId: providerId || null });
      if (bindGen.current[profile.id] !== gen) return; // 已经被更晚的一次顶掉
      onProfileChanged(updated);
    } catch (error) {
      if (bindGen.current[profile.id] !== gen) return;
      notify(error instanceof Error ? error.message : "供应商绑定失败");
    } finally {
      if (bindGen.current[profile.id] === gen) {
        setBindingIds((current) => current.filter((id) => id !== profile.id));
      }
    }
  };

  const rows = executorRows(detected, profiles);

  // 一家都没找到时整块就是「去装一个」,同项目那一站的空态。
  if (detected && !rows.length) {
    return (
      <div className="onboarding-empty">
        <b>没找到智能体 CLI</b>
        <p>先在这台机器上装好 Claude Code、Codex 或别的智能体 CLI。</p>
        <Button disabled={detecting} onClick={() => void detect()}>{detecting ? "检测中…" : "重新检测"}</Button>
      </div>
    );
  }

  return (
    <>
      {detectError && <p className="onboarding-retry" role="status">{detectError}</p>}
      <ul className="onboarding-rows">
        {rows.map(({ key, type, name, note, cli, profile }) => (
          <li key={key}>
            <AgentIcon agent={type} size={20} className="onboarding-agent-icon" />
            <div className="onboarding-agent-name">
              <b>{name}</b>
              <small>{note}</small>
            </div>
            {profile ? (
              <>
                <ProviderPick
                  profile={profile}
                  providers={providers}
                  busy={bindingIds.includes(profile.id)}
                  onPick={(providerId) => void bind(profile, providerId)}
                />
                <span className="onboarding-registered">
                  <Check size={12} weight="bold" aria-hidden="true" />
                  已注册
                </span>
              </>
            ) : cli && (cli.versionWarning ? (
              <span className="onboarding-needs-upgrade">需升级</span>
            ) : (
              <Button
                className="onboarding-register"
                aria-label={`注册 ${cli.name}`}
                disabled={registeringKey !== null}
                onClick={() => void register(cli)}
              >
                {registeringKey === cli.key ? "注册中…" : "注册"}
              </Button>
            ))}
            {!profile && cli?.versionWarning && <p className="onboarding-blocked">{cli.versionWarning}</p>}
            {/* 本平台的前提(目前只有 Windows 侧会有,例如「需要先装 Git for Windows」)。 */}
            {cli?.platformNote && <p className="onboarding-row-note">{cli.platformNote}</p>}
            {/* 注册出来 ≠ 派得动。隔离档下服务端现算的拒绝理由直接摆在这一行上 ——
                不说的话用户要到真正派任务时才知道它跑不起来。 */}
            {profile?.dispatchBlocked && <p className="onboarding-blocked">{profile.dispatchBlocked}</p>}
            {profile?.naviMcp?.detail && <p className="onboarding-blocked">{profile.naviMcp.detail}</p>}
          </li>
        ))}
        <li className="onboarding-rows-action">
          <button type="button" disabled={detecting} onClick={() => void detect()}>
            {detecting ? <NaviLoader size={14} /> : <ArrowsClockwise size={14} aria-hidden="true" />}
            {detecting ? "正在检测本机的智能体 CLI…" : "重新检测"}
          </button>
        </li>
      </ul>
    </>
  );
}

interface ExecutorRow {
  key: string;
  type?: AgentType;
  name: string;
  note: string;
  cli?: DetectedCli;
  profile?: AgentExecutorProfile;
}

/**
 * 检测结果和已有执行器并成一张表,**顺序跟着检测目录走**:注册一家,那一行留在原地,不会跳到
 * 别处去。同一家有好几个 Profile(多人实例、导入过配置)时各占一行,用 Profile 自己的名字区分;
 * 检测不到 CLI 的执行器排在最后 —— 它还在,只是此刻跑不起来,不能就这么不见了。
 */
function executorRows(detected: DetectedCli[] | null, profiles: AgentExecutorProfile[]): ExecutorRow[] {
  const available = (detected ?? []).filter((cli) => cli.available);
  const rows = available.flatMap((cli): ExecutorRow[] => {
    const base = { type: cli.type, name: cli.name, note: shortVersion(cli), cli };
    const own = profiles.filter((profile) => profile.type === cli.type);
    if (!own.length) return [{ ...base, key: cli.key }];
    return own.map((profile, index) => ({
      ...base,
      // 第一个沿用 CLI 的键:注册前后是同一行,React 不必拆了重建。
      key: index ? profile.id : cli.key,
      note: own.length > 1 ? profile.name : base.note,
      profile,
    }));
  });
  const orphans = profiles.filter((profile) => !available.some((cli) => cli.type === profile.type));
  return [...rows, ...orphans.map((profile): ExecutorRow => ({
    key: profile.id,
    type: profile.type,
    name: profile.name,
    note: detected ? "本机没检测到这个 CLI" : "",
    profile,
  }))];
}

/** 各家 `--version` 的写法不一(`codex-cli 0.148.0`、`2.1.283 (Claude Code)`),名字就在左边,只留号。 */
function shortVersion(cli: DetectedCli): string {
  return cli.version?.match(/\d+(?:\.\d+)+(?:-[\w.]+)?/)?.[0] ?? cli.version ?? cli.path ?? "";
}

/** 有得选才出现:这家 CLI 不支持接供应商、或上一站没加协议对得上的,就没有这颗下拉。 */
function ProviderPick({ profile, providers, busy, onPick }: {
  profile: AgentExecutorProfile;
  providers: LlmProvider[];
  busy: boolean;
  onPick: (providerId: string) => void;
}) {
  const matching = providersForAgent(profile.type, providers);
  if (!matching.length) return null;
  const options: DropdownOption[] = [
    { value: "", label: "CLI 官方账号" },
    ...matching.map((provider) => ({
      value: provider.id,
      label: provider.name,
      detail: provider.hasKey ? "" : "缺 Key",
    })),
  ];
  return (
    <Dropdown
      label={`${profile.name} 的供应商`}
      className="onboarding-provider-pick"
      value={profile.providerId ?? ""}
      disabled={busy}
      filterable={false}
      options={options}
      onChange={onPick}
    />
  );
}
