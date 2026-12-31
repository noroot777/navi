import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { AgentExecutorProfile, AgentType, DiscussionRounds } from "@navi/shared";
import { discussionTargets, duplicateDiscussionTarget, DISCUSSION_SIZE } from "@navi/shared/discussion";
import { useProviders } from "../lib/modelCatalog.ts";
import { sameExecutor } from "@navi/shared/executors";
import type { CreateReviewChoice } from "@navi/shared/review-on-create";
import { api } from "../lib/api.ts";
import { readProjectGitRun } from "../workspace/projectGitRuns.ts";
import { useProjectGit } from "../workspace/useProjectGit.ts";
import type { AgentModelSelection, MentionTarget } from "./mentionPicker.ts";
import {
  initialVerb, isSelfCall, readDiscussRounds, rememberCall, rememberDiscussRounds, rememberedTarget, discussPeople, editDiscussPerson,
  type BaseContext, type CallAbility, type CallVerb, type DispatchBase, type ReplyCall,
} from "./replyCall.ts";

export type DiscussionHost = { agentType: AgentType; executorId: string | null; model: string | null };

/**
 * 回复框里叫了谁、来做什么（纯逻辑在 replyCall.ts）。叫人只活在这一个框里：换任务、发出去、点小叉
 * 都清掉；正文、附件不归它管，换做法、取消叫人一个字都不动。
 */
export function useReplyCall({ host, ability, profiles, state }: {
  host: DiscussionHost;
  /** 这里能不能派出去、能不能开讨论（普通的独立任务才能）。 */
  ability: CallAbility;
  profiles: AgentExecutorProfile[];
  /** 叫人的状态放在外面（新建框放进草稿，面板卸载了还在）；不给就活在这个组件里。 */
  state?: [ReplyCall | null, Dispatch<SetStateAction<ReplyCall | null>>];
}) {
  const providers = useProviders();
  const { dispatchable } = ability;
  const local = useState<ReplyCall | null>(null);
  const [call, setCall] = state ?? local;
  // 记下的执行器后来被删了：退回「这个执行器类型的默认」，别把一个不存在的 id 发出去。
  const known = (target: MentionTarget): MentionTarget => (
    target.executorId && profiles.length && !profiles.some((profile) => profile.id === target.executorId)
      ? { ...target, executorId: null } : target
  );
  const selfOf = (agent: AgentType) => isSelfCall(agent, host.agentType);
  // `/派` 时还没叫过人：先开 `@` 菜单让选，这次选中的那一个直接停在「派出去」。这份预选只属于这一次
  // 选人：菜单开过又收起（Esc、删掉 @、改选文件 / 随手记）就作废，不留给之后的普通 `@`。
  const pending = useRef<{ verb: CallVerb; opened: boolean } | null>(null);
  const pend = (verb: CallVerb) => { pending.current = { verb, opened: false }; };
  /** 接 `@` 菜单开没开着。 */
  const picking = (open: boolean) => {
    const current = pending.current;
    if (!current) return;
    if (open) current.opened = true;
    else if (current.opened) pending.current = null;
  };

  const fresh = (target: MentionTarget, verb: CallVerb): ReplyCall => ({ target, verb, base: "here", others: [], rounds: readDiscussRounds() });
  const start = (agent: AgentType, prefer: CallVerb | null = null) => {
    const verb = pending.current?.verb ?? prefer;
    pending.current = null;
    setCall(fresh(known(rememberedTarget(agent)), initialVerb(selfOf(agent), verb, ability)));
  };
  /** 撤回一条排着的召唤：放回当初叫的那一套。 */
  const restore = (target: MentionTarget) => setCall(fresh(target, "ask"));
  const setVerb = (verb: CallVerb) => setCall((current) => (
    !current || (selfOf(current.target.agent) && verb === "ask") ? current
      : { ...current, verb, others: verb === "discuss" ? current.others : [] }
  ));
  const editPerson = (index: number, person: MentionTarget | null) => setCall((current) =>
    current?.verb === "discuss" ? editDiscussPerson(current, index, person) : current);
  const addPerson = (agent: AgentType) => setCall((current) => {
    if (current?.verb !== "discuss") return current;
    const index = discussPeople(current).length;
    if (index >= DISCUSSION_SIZE) return current;
    return editDiscussPerson(current, index, known(rememberedTarget(agent)));
  });
  const participants = call?.verb === "discuss"
    ? discussPeople(call).map((person) => ({ ...person, agentType: person.agent })) : [];
  const discussionHold = participants.length === 1 ? "请选择另一位讨论者" : participants.length ? duplicateDiscussionTarget(discussionTargets(participants,
    profiles.map((profile) => ({ ...profile, providerModel: providers.find((p) => p.id === profile.providerId)?.model })))) : null;
  const setRounds = (rounds: DiscussionRounds) => {
    rememberDiscussRounds(rounds);
    setCall((current) => (current ? { ...current, rounds } : current));
  };
  const setBase = (base: DispatchBase) => setCall((current) => (current ? { ...current, base } : current));
  const setReview = (review: CreateReviewChoice) => setCall((current) => (current ? { ...current, review } : current));
  // 胶囊上换人 / 换模型：执行器没换就把已选的智能水平留着，换了执行器才清成「跟随」（旧档位在新 CLI 上
  // 多半根本不存在）。
  const commitTarget = (next: AgentModelSelection) => setCall((current) => {
    if (!current) return current;
    const kept = sameExecutor(
      { agentType: next.agent, executorId: next.executorId },
      { agentType: current.target.agent, executorId: current.target.executorId },
    );
    const self = (dispatchable || ability.discussable) && selfOf(next.agent);
    return {
      ...current,
      target: { ...next, reasoningEffort: kept ? current.target.reasoningEffort : null },
      verb: self ? initialVerb(true, current.verb, ability) : current.verb,
    };
  });
  const commitEffort = (effort: string) => setCall((current) => (
    current ? { ...current, target: { ...current.target, reasoningEffort: effort || null } } : current
  ));
  const cancel = () => {
    pending.current = null;
    setCall(null);
  };
  const drop = (agent: AgentType) => setCall((current) =>
    current?.verb === "ask" && current.target.agent === agent ? null : current);
  /**
   * 发出去了：记住叫的是谁、对他用的那一套，下次叫他（或 `/派`）先摆这一套。只清发出去的那一版——
   * 每一处改动（换人、换做法、换开工位置）都换一个新对象，发送途中动过就是下一句的设置，整份留着。
   */
  const remember = (snapshot: ReplyCall) => {
    for (const other of snapshot.others) rememberCall(other);
    rememberCall(snapshot.target);
  };
  const sent = (snapshot: ReplyCall) => {
    remember(snapshot);
    setCall((current) => (current === snapshot ? null : current));
  };

  return {
    call,
    discussionFull: participants.length >= DISCUSSION_SIZE,
    self: !!call && (dispatchable || ability.discussable) && selfOf(call.target.agent),
    start, pend, picking, restore, setVerb, setBase, setReview, addPerson, editPerson, discussionHold, setRounds, commitTarget, commitEffort, cancel, drop, sent,
    /** 只记住这一套、不动叫着的人（新建框：叫的人跟草稿一起由提交结算去清，见 DraftStore 的 settleSubmission）。 */
    remember,
  };
}

/**
 * 派出去时「从哪开工」要的那几样：是不是仓库、有哪些分支、新任务默认开不开 worktree。每次进到「派出去」
 * 现取一次（项目配置、分支随时会变），离开就丢掉。
 *
 * 读不到（任何一样失败）就是 failed，不是「没得选」：那时不知道「接着这里的代码」在哪，按默认发出去会
 * 悄悄从别的代码开工，所以拦着不让派，给一颗重试。
 */
export type DispatchBaseLoad =
  | { status: "loading"; value: null; error: null }
  | { status: "ready"; value: BaseContext; error: null }
  | { status: "failed"; value: null; error: string };

export type DispatchRemotes = { refresh: () => void; fetching: boolean; error: string | null };

export function useDispatchBaseContext(projectId: string, active: boolean): DispatchBaseLoad & { retry: () => void; remotes: DispatchRemotes | undefined } {
  type Loaded = { projectId: string; value: BaseContext; error: null } | { projectId: string; value: null; error: string };
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [fetchError, setFetchError] = useState<{ projectId: string; error: string } | null>(null);
  const git = useProjectGit(active ? projectId : null, false);
  const load = useCallback(async (): Promise<Loaded> => {
    try {
      const [health, branches, projects] = await Promise.all([api.projectHealth(projectId), api.projectBranches(projectId), api.projects()]);
      const project = projects.find((item) => item.id === projectId);
      return { projectId, value: { isRepo: health.isRepo, ...branches, worktreeDefault: project?.useWorktreeDefault ?? true }, error: null };
    } catch (error) {
      return { projectId, value: null, error: error instanceof Error ? error.message : String(error) };
    }
  }, [projectId]);
  const key = active && loaded?.projectId === projectId ? loaded : null;
  useEffect(() => {
    if (!active) { setLoaded(null); return; }
    if (key) return;
    let alive = true;
    void load().then((next) => { if (alive) setLoaded(next); });
    return () => { alive = false; };
  }, [active, key, load]);
  // 每趟刷新一个代次：结果只认最新那一趟（同一项目连刷两次、切走又切回，早先那趟迟到也作废）。
  const refreshSeq = useRef(0);
  const [refreshing, setRefreshing] = useState<{ projectId: string; seq: number } | null>(null);
  const retry = useCallback(() => { refreshSeq.current += 1; setLoaded(null); }, []);
  // 刷新远端分支：走侧栏分支胶囊同一本账（fetch --prune），拉取加重读算一趟，成了就在原地换上新清单，不闪回「读取中」。
  const refresh = useCallback(() => {
    const seq = ++refreshSeq.current;
    const latest = () => seq === refreshSeq.current;
    setRefreshing({ projectId, seq });
    void git.run("fetch", () => api.projectGitFetch(projectId)).then(async (ok) => {
      try {
        if (!ok) {
          if (latest()) setFetchError({ projectId, error: readProjectGitRun(projectId).error ?? "刷新远端分支失败" });
          return;
        }
        // 拉到了、重读清单却没成：旧清单留着，但得说出来，不能当刷新成功。
        const next = await load();
        if (!latest()) return;
        if (next.value) { setFetchError(null); setLoaded(next); }
        else setFetchError({ projectId, error: `远端已经拉到，但重读分支清单失败：${next.error}` });
      } finally {
        setRefreshing((now) => (now?.seq === seq ? null : now));
      }
    });
  }, [git, projectId, load]);
  const remotes = key?.value?.remotes?.length
    ? {
      refresh,
      fetching: git.busy === "fetch" || refreshing?.projectId === projectId,
      error: fetchError?.projectId === projectId ? fetchError.error : null,
    }
    : undefined;
  if (!key) return { status: "loading", value: null, error: null, retry, remotes };
  return key.value ? { status: "ready", value: key.value, error: null, retry, remotes } : { status: "failed", value: null, error: key.error!, retry, remotes };
}
