// work 装配（assembly.ts）：任务、会话、agent 都在这台机器上 —— 自用、多人「在服务器上干活」、桌面版。
// 启动时的恢复、对账、清扫，监听之后的调度器、飞书、CLI 模型探测，都只在这一套里。下面的顺序
// 和各段注释原样从 main.ts 搬过来，顺序约束仍然成立。
import { readEnv } from "@navi/shared/env-names";
import type { Hono } from "hono";
import type { AssembledServer } from "./assembly.js";
import { IS_PREVIEW_INSTANCE } from "./preview-instance.js";
import { singletonLock } from "./startup-lock.js";
import { mountSpa } from "./spa-serving.js";
import { webHashHeader } from "./web-build.js";

export async function bootWork(): Promise<AssembledServer> {
  // 单例锁已持有，任务读取、导出和后台清理尚未开始。在线维护命令也调用 ensureSchema，那里不能重放正在切换的快照。
  await (await import("./handoff-discussion-journal.js")).recoverDiscussionSnapshots();
  const [{ migrateQueues }, { reconcileInterrupted }, { reattachRunningTasks }, { sweepRunLogs }, schedulesModule, api] =
    await Promise.all([
      import("./db/migrateQueues.js"),
      import("./orchestrator.js"),
      import("./reattach.js"),
      import("./run-logs-gc.js"),
      import("./schedules.js"),
      import("./work-api.js").then(({ workApi }) => workApi()),
    ]);
  const [{ resourceGate }, { botWriteGate, botActionEffects }, { personalWriteGate }, { withHandoffActor }, { actorOf, ownerIdOf }, { requestReceipts }, previewProxy, { attachPreviewUpgrades }, { mountReviewVideos }, { mountMobilePages }, { guardMonitorHook }] =
    await Promise.all([
      import("./auth/resource-gate.js"),
      import("./bot/gate.js"),
      import("./auth/personal-gate.js"),
      import("./auth/handoff-outbound.js"),
      import("./auth/context.js"),
      import("./request-receipts.js"),
      import("./preview-proxy.js"),
      import("./preview-proxy-upgrade.js"),
      import("./review-videos.js"),
      import("./spa-serving.js"),
      import("./monitor-hook-failsafe.js"),
    ]);

  const { chatService } = await import("./chat/service.js");
  await chatService.recover();
  // 测试库档第一次从主库播种，之后复用这个 worktree 自己的副本。
  const seedFrom = readEnv(process.env, "NAVI_SEED_FROM");
  if (seedFrom) {
    const { seedPreviewDb } = await import("./preview-seed.js");
    const mode = readEnv(process.env, "NAVI_SEED_MODE") === "config" ? "config" : "snapshot";
    await seedPreviewDb(seedFrom, mode);
  }
  // 测试库会持久，所以每次启动都重新洗运行态；不能只在首次播种时洗。
  if (IS_PREVIEW_INSTANCE) {
    const { sanitizeSnapshot } = await import("./preview-seed.js");
    const washed = await sanitizeSnapshot((await import("./db/index.js")).dbClient);
    console.log(`[navi] 预览库已洗运行态：${washed.join("、") || "无"}`);
  }
  const usageRepair = await (await import("./usage-repair.js")).repairLegacyUsageAccounting();
  if (!usageRepair.alreadyApplied) {
    console.log(
      `[navi] Token 历史账已校正：Codex ${usageRepair.repairedCodexSessions} 条，`
      + `Claude ${usageRepair.repairedClaudeSessions} 条，证据不足跳过 ${usageRepair.skippedSessions} 条`,
    );
  }
  // 只影响「N 轮里几轮是哨兵唤醒」那一行拆分,没做完就下次启动再来,不拦启动。
  try {
    const wakes = await (await import("./monitor-wake-turns-backfill.js")).backfillMonitorWakeTurns();
    if (!wakes.alreadyApplied) {
      console.log(`[navi] 哨兵唤醒回合已回填：${wakes.sessions} 条会话、${wakes.turns} 轮`
        + (wakes.retry ? `；${wakes.retry} 条会话这次没读到证据，下次启动再补` : ""));
    }
  } catch (error) {
    console.warn(`[navi] 哨兵唤醒回合回填失败（下次启动重试）: ${String(error)}`);
  }
  await migrateQueues(); // 一次性把 legacy depends_on / resume_depends_on 迁到 queue_items（幂等）
  // 回合级停滞看门狗的判决从此自动落库:**加载那个模块就等于装上了**(理由见它顶部 ——
  // 显式装配只在一条启动路径上成立,换个入口就静默不落库,而那正是审查 F3 的形状)。
  // 这一句只为副作用,而且排在接管之前:接管回来的那些会话随后要是又熔断,判决同样得留得下来。
  const stallPersist = await import("./turn-stall-persist.js");
  // 顺手把判决日志压到「只剩还没销账的那些」。**必须排在接管之前**:这一刻本进程还没作出过
  // 任何判决、也没有任何人在读,读-改-写才是安全的。判据是日志自己记的销账记录(由结算之后那
  // 一句 `clearStallFailure` 追加),不是任何代理指标 —— 为什么不能是条数、年龄,或者「回合区间
  // 收口了」,见 turn-stall-journal.ts 文件头那四条(四个都是审查实测打回来的)。
  await stallPersist.compactStallVerdicts().catch((error) => {
    console.warn("[navi] 判决日志压缩跳过(内容一个字没动):", error);
    return null;
  });
  // **顺序不能反**：先把还活着的 agent 接管回来（它们的输出走文件，压根没随上
  // 一个 server 进程一起死），再 reconcile 剩下那些真被打断的。反过来的话，一个
  // 正在干活的 agent 会先被判 failed，用户一点重试就有第二个 agent 进同一个
  // worktree —— 那是数据损坏，不是显示问题。
  // 预览永远不接管、不结算真 agent。即使某份旧库没洗干净，这道硬闸也保证它不碰真进程。
  if (!IS_PREVIEW_INSTANCE) {
    // 自动开工先按住，接回之后数名额才数得对（launch-request.ts），由下面 startPrerequisiteLaunches 放开。
    (await import("./launch-request.js")).holdLaunchesForBoot();
    // 系统通知记底要排在接回、收拾之前：之后收拾出来的中断才是「新发生的」，不会被当成历史记掉（system-notify.ts）。
    await (await import("./system-notify.js")).baselineSystemNotify()
      .catch((err) => console.error("[navi] 系统通知记底失败（不影响启动，全量对账时再记）:", err));
    await (await import("./bot/notify.js")).baselineBotReplyNotify()
      .catch((err) => console.error("[navi] Bot 回复通知记底失败（不影响启动，全量对账时再记）:", err));
    await reattachRunningTasks();
    // 回合里交出去、那一轮却没被接回来的哨兵结果退回待发送 —— 必须夹在这两步之间
    // (顺序的理由见 monitor-turn-handoff.ts 的 `returnOrphanTurnHandoffs`)。
    await (await import("./monitor-turn-handoff.js")).returnOrphanTurnHandoffs()
      .catch((err) => console.error("[navi] 退回孤儿回合内交付失败（不影响启动）:", err));
    await reconcileInterrupted(); // recover tasks left "running"/"queued" by a previous crash/restart

    // 撞在故障窗口里丢掉的那次队列推进补回来(判据与边界见 scheduler.ts 的
    // recoverQueueAdvances)。**必须排在 reconcileInterrupted 之后**:被打断的
    // running/queued 要先落 failed,这里读到的才是结算完的现场。
    await (await import("./scheduler.js")).recoverQueueAdvances()
      .catch((err) => console.error("[navi] 队列推进补办失败（不影响启动）:", err));

    // 哨兵接回来。它们的进程本来就没跟着死（那是整件事的全部意义），这里只是把 tail
    // 和定时器重新挂上；认不出来的落 lost，不冒充还在盯。
    const { reattachMonitors } = await import("./monitors.js");
    const monitorRecovery = await reattachMonitors().catch((err) => {
      console.error("[navi] 哨兵接回失败（不影响启动）:", err);
      return null;
    });
    const handoff = monitorRecovery?.handoff;
    if (monitorRecovery?.attached || monitorRecovery?.lost || monitorRecovery?.pending
      || monitorRecovery?.failed || handoff?.delivered || handoff?.dropped || handoff?.failed) {
      // `pending` 单独说一句:那几条**既没接回来、也没判没**(pid 还空着、这一刻又认不回来),
      // 行原样留着等下一次问 —— 并进任何一边都是撒谎(第 19 轮审查 F2)。
      console.log(
        `[navi] 哨兵：接回 ${monitorRecovery?.attached ?? 0} 个，${monitorRecovery?.lost ?? 0} 个进程已不在`
        + (monitorRecovery?.pending ? `，${monitorRecovery?.pending ?? 0} 个这一刻认不回身份（创建意图留着）` : "")
        // `failed` 也要报出来:那几条的**监督已经立好**(日志照收、到点照收),欠的只是接管
        // 那一趟结论,已经排了有界重试(第 22 轮审查 F1-A)。不说一句就只有 server 日志里
        // 那行 error 知道这件事。
        + (monitorRecovery?.failed ? `，${monitorRecovery?.failed ?? 0} 个这一次没接管成功（已排重试，日志和期限照旧在盯）` : "")
        // 上一次死在「结局已写定、结束通知还没入队」中间的那几条,这一趟把那笔交接补完了
        // (第 1 轮审查 F1)。不说一句的话,这件事只有库里那两列知道。
        // **三种结局分开说**(第 2 轮审查 N2):上一版 await 一个吞掉异常的函数之后无条件 +1,
        // 于是「补发期间入队继续失败」会被打印成「已补发」—— 凭证明明还在库里挂着。
        + (handoff?.delivered ? `，${handoff.delivered} 条上次没来得及入队的结束通知已补发` : "")
        + (handoff?.dropped ? `，${handoff.dropped} 条结束通知已无人可收（任务终态/归档）` : "")
        + (handoff?.failed ? `，${handoff.failed} 条结束通知这一趟仍没送出去（已排重试，凭证留着）` : ""),
      );
    }
    // 结束通知的**常驻**负责人(第 2 轮审查 F3):开机补发只是第一跳,之后每分钟巡检一次,
    // 失败按阶梯退避重试。少了它,一次瞬时写失败就得等到下次重启才会再试。
    const { startResultHandoffSweeper } = await import("./monitor-handoff-retry.js");
    startResultHandoffSweeper();

    // 「已停止」不等于「已退出」:上一辈子有人把它停了、信号发出去了、命令却没死,而那一版
    // 的停止路径没留下责任 —— 接回只看 running、债务清扫只看账本,中间漏的就是这一类
    // (第 5 轮审查 F1)。**排在债务清扫之前**:这里新记下的责任由它在同一次开机里接着推。
    const { reclaimUnconfirmedStops } = await import("./monitor-reclaim.js");
    await reclaimUnconfirmedStops().catch((err) => {
      console.error("[navi] 「已停止但没确认退出」的哨兵重收失败（不影响启动）:", err);
      return 0;
    });
    // 上一个 server 没能收掉的哨兵进程:停止失败时留下的**回收责任**,现在是最后一次机会
    // (它们的任务多半已经被删掉了,`monitors` 里也没有行,所以接回那一步看不见它们)。
    const { sweepMonitorReclaimDebts } = await import("./monitor-reclaim-debts.js");
    const debts = await sweepMonitorReclaimDebts().catch((err) => {
      console.error("[navi] 哨兵回收责任清扫失败（不影响启动）:", err);
      return null;
    });
    if (debts?.settled || debts?.left) {
      console.log(`[navi] 哨兵回收责任：收档 ${debts.settled} 笔，仍收不掉 ${debts.left} 笔`);
    }
    // claude 自带 Monitor 的投影没有 pid，上面那一步按 kind 整批跳过了它们，得单独判一次。
    // **必须排在 reattachRunningTasks 之后**：它按「来源 agent 进程还在不在」裁决，而那些
    // 进程正是上面那一步接回来的；提前跑会把一批还活着的投影误判成死的。
    const { loseDeadClaudeMonitors } = await import("./claude-monitor-startup.js");
    const claudeMonitorSweep = await loseDeadClaudeMonitors().catch((err) => {
      console.error("[navi] 内置 Monitor 投影收尾失败（不影响启动）:", err);
      return { kept: 0, lost: 0 };
    });
    if (claudeMonitorSweep.kept || claudeMonitorSweep.lost) {
      console.log(`[navi] 内置 Monitor 投影：${claudeMonitorSweep.kept} 个来源仍在跑，${claudeMonitorSweep.lost} 个来源已不在`);
    }
    // 上一轮留在「正在跑」的验收前置命令：还在跑的接管、已经跑完的按退出档结算，
    // 拿不到真实结果的才如实落成「被打断」—— 留一个永远转圈的幽灵最坑人。
    const { recoverAcceptGates } = await import("./accept-gate.js");
    const gates = await recoverAcceptGates().catch((err) => {
      console.error("[navi] 验收前置命令对账失败（不影响启动）:", err);
      return { interrupted: 0, resumed: 0, settled: 0 };
    });
    if (gates.interrupted || gates.resumed || gates.settled) console.log(`[navi] 验收前置命令：接管 ${gates.resumed} 条，`
      + `按退出结果结算 ${gates.settled} 条，被重启打断 ${gates.interrupted} 条`);
    // 已了结任务的验收快照、过了保留期的原始事件流，启动后每 6 小时回收一次。排在门禁对账之后：
    // 快照的判据要看门禁行的最终状态。
    const { startRunDiskMaintenance } = await import("./run-disk-maintenance.js");
    startRunDiskMaintenance();
    // 工作回顾的后台整理（retro/worker.ts）：回合收尾后按事归档、每天收口一次、慢慢补历史。
    const { startRetroWorker } = await import("./retro/start.js");
    startRetroWorker();
    // 自由审查对账要排在 reattach 之后：它以「有没有接回的 reviewer 会话」为判据，
    // 收拾死在投递链上的 reviewing run（详见 free-review-reconcile.ts）。
    const { reconcileFreeReviews } = await import("./free-review-reconcile.js");
    await reconcileFreeReviews().catch((err) => console.error("[navi] 自由审查对账失败（不影响启动）:", err));
    const { reconcileRegressionSettlements, startRegressionSettlementRecovery } = await import("./regression-settlement.js");
    await reconcileRegressionSettlements().catch((err) => console.error("[navi] 延期验证结算对账失败（不影响启动）:", err));
    startRegressionSettlementRecovery();
    // 驳回后的辩论同理：`running` 落库，而推进它的投递链只活在内存里（见 free-review-debate.ts）。
    const { reconcileFreeReviewDebates } = await import("./free-review-debate.js");
    await reconcileFreeReviewDebates().catch((err) => console.error("[navi] 审查辩论对账失败（不影响启动）:", err));
    const { reconcileDiscussions } = await import("./discussion.js");
    await reconcileDiscussions().catch((err) => console.error("[navi] 讨论对账失败（不影响启动）:", err));
    const { reconcileAdvices } = await import("./advice/run.js");
    await reconcileAdvices().catch((err) => console.error("[navi] 顾问记录对账失败（不影响启动）:", err));
    // 裁定已落账、预约还没来得及当场兑现就重启了的那几条（见 free-review-ruling-release.ts）。
    // 排在审查对账之后：它要先看清哪些审查链还在 reviewing。
    const { releaseHeldReservations } = await import("./free-review-ruling-release.js");
    await releaseHeldReservations().catch((err) => console.error("[navi] 裁定后预约补发失败（不影响启动）:", err));
    // 交给任务去解的冲突（conflict-recovery.ts）：没送出去的补送、解完欠着的重新审查接着开。排在接回之后（还在解的
    // 那一轮先占上锁）、开工请求之前（前置站没站稳要看它解没解完）。
    const { startConflictHandoffs } = await import("./conflict-recovery.js");
    await startConflictHandoffs().catch((err) => console.error("[navi] 冲突交接补办失败（不影响启动，每分钟再扫）:", err));
    // 等验收的任务和目标分支冲不冲突（merge-conflict-watch.ts）：后台预演，只做标记。
    (await import("./merge-conflict-watch.js")).startMergeConflictWatch();
    // 开工请求是持久的（分组运行、派活单、接着跑、前置站齐，launch-request.ts）：重启前没起的、重启期间
    // 站稳的在这里补办，之后每分钟兜底扫一遍。排在接回之后：同组名额数的是此刻占着执行回合的条数，接回来
    // 的那几条要先占上锁。排在审查对账之后：前置站没站稳要看审查链收拾完的现场。
    const { startPrerequisiteLaunches } = await import("./prerequisite-launch.js");
    await startPrerequisiteLaunches().catch((err) => console.error("[navi] 等齐就起补办失败（不影响启动）:", err));
    // Bot 的回合一收口就看要不要自动压缩上下文（bot/context-turn.ts）。开机时错过的那一下由下一轮起跑前补。
    (await import("./bot/context-turn.js")).startBotContextWatch();
    // 派出去就算完成还欠着的收尾（dispatch-suggestion-settle.ts）：排在接回之后，在跑的回合先占上锁。
    const { startLaunchDebtSweeps } = await import("./dispatch-suggestion-settle.js");
    await startLaunchDebtSweeps().catch((err) => console.error("[navi] 派出去之后的收尾补办失败（不影响启动，每分钟再扫）:", err));
    // 智能体登记了「改到独立工作区」、回合结束后还没来得及叫起下一回合就重启了的（task-worktree-move.ts）。
    await (await import("./task-worktree-move.js")).recoverWorktreeMoves();
  }
  // navi MCP 登记自检。放在这里是因为它跟任务能不能交卷直接相关：缺了它 agent 干完活
  // 也记 failed，而这一趟能在第一个任务起跑之前就说出来。两档各做一件事：隔离档的目录
  // 是 navi 自己建的，缺了直接补上；自用/共用档读的是用户自己的 CLI 配置，**一个字节都
  // 不改**，只把缺口点名到文件路径。best-effort，出错只出声不拦启动。
  //
  // **不 await**：确认缺口要问 CLI 本人（起一次子进程，CLI 挂住时要等到预算用完），排在
  // 监听前面就是把这段时间整个加到启动上 —— 而它要提醒的恰恰是缺登记的那些机器（新链
  // 第 1 轮审查第 5 条）。它跟监听没有先后依赖：隔离档每次起跑前还会再补一遍
  // （`ensureUserCliDir`），告警晚几秒出来不改变任何结论。
  if (!IS_PREVIEW_INSTANCE) {
    void (async () => {
      const { sweepPersonalNaviMcp } = await import("./auth/user-cli.js");
      await sweepPersonalNaviMcp();
    })().catch((err) => console.error("[navi] 个人 CLI 的 Navi MCP 自检失败（不影响启动）:", err));
  }
  // 上一个 navi 留下的逃逸追踪文件(tmpdir 里的空文件)。证据的寿命跟着「还能不能取到人」
  // 走、不再有硬期限(见 executors/kill.ts),所以「进程整个没了、内存里的租约也没了」这条
  // 路得有人收。只删「创建者 pid 已经不在 + 此刻没有活着的持有者」的那些,所以不会碰到
  // 另一个 navi 实例正用着的文件。best-effort。
  void (async () => {
    const { sweepOrphanTrackFiles } = await import("./executors/kill.js");
    const removed = await sweepOrphanTrackFiles();
    if (removed) console.log(`[navi] 回收 ${removed} 个上一轮遗留的逃逸追踪文件`);
  })().catch((err) => console.error("[navi] 逃逸追踪文件回收失败（不影响运行）:", err));
  // 上一辈子没收干净的 agent 后代:那一轮的清理明确答出「还有残留」或者「没问清楚」,
  // 责任落在 `agent_cleanup_debts` 上(见那张表的注释)。**排在接管之后**:接回来的那些
  // 运行自己还会再走一次清理,这里只追真正没人管的。best-effort,不影响启动。
  void (async () => {
    const { sweepAgentCleanupDebts, listOpenCleanupDebts } = await import("./executors/cleanup-debt.js");
    const swept = await sweepAgentCleanupDebts();
    // **问不出来要说问不出来**:报成 0/0/0 跟「扫完了,一笔都没有」长得一样(第 2 轮审查 N3)。
    if (!swept.ok) {
      console.warn(`[navi] agent 清理责任这一问没答出来(${swept.reason}):这一轮没能确认有没有`
        + "没收干净的后代,POST /api/cleanup-debts/sweep 可以再追一次");
      return;
    }
    if (swept.settled || swept.left || swept.closed || swept.vanished || swept.stuck) {
      console.log(`[navi] agent 清理责任:销账 ${swept.settled} 笔,仍没收干净 ${swept.left} 笔,`
        + `追不下去 ${swept.closed} 笔,清理路径自己销掉 ${swept.vanished} 笔,`
        + `这一轮连行都读不出来 ${swept.stuck} 笔`);
    }
    // 只在内存里扛着的那几笔**跨不过重启**,所以单独说一句:这是真正的责任丢失风险,
    // 混在上面那一串计数里看不出来。
    if (swept.pendingNotes) {
      console.warn(`[navi] 还有 ${swept.pendingNotes} 笔清理责任只在内存里(落库失败,这一轮`
        + `补投成功 ${swept.landedNotes} 笔):这几笔跨不过重启`);
    }
    // 还没收干净的那几笔**逐条如实报出来**:静默只会让用户得出「停止按钮坏了」。
    const listing = await listOpenCleanupDebts();
    if (!listing.ok) {
      console.warn(`[navi] 没收干净的那几笔读不出来(${listing.reason}):别把这当成没有`);
      return;
    }
    for (const debt of listing.debts) {
      console.warn(`[navi] 这一次运行的后代还没收干净(记号 ${debt.unitToken}、根 pid=${debt.rootPid ?? "?"}):`
        + `${debt.detail}。可在 /api/cleanup-debts 查看,POST /api/cleanup-debts/sweep 再追一次`);
    }
  })().catch((err) => console.error("[navi] agent 清理责任清扫失败（不影响运行）:", err));
  // 回收上一轮遗留的原始输出文件（纯传输介质，正文早已进 .md）。放在接管之后：
  // 它靠 sessions 判断哪些文件仍在用，接管完那份名单才是准的。best-effort。
  void sweepRunLogs()
    .then(({ removed, bytes, fifos }) => {
      if (removed) console.log(`[navi] 回收 ${removed} 个已结束运行的原始输出文件（${(bytes / 1048576).toFixed(1)} MB）`);
      if (fifos) console.log(`[navi] 回收 ${fifos} 根已经没人开着的 agent stdin 管道`);
    })
    .catch((err) => console.error("[navi] 原始输出文件回收失败（不影响运行）:", err));
  // 预览进程是 navi 主动起的长驻服务，判据全落在盘上（data/runs/<task>/preview.json），
  // 所以重启后照样收得掉：先扫一遍孤儿，之后定时收 idle 那一档。
  const { startPreviewSweeper } = await import("./preview.js");
  startPreviewSweeper();
  // 技能清单预热:第一次在输入框敲 `/` 之前就把磁盘扫完(冷扫 ~15ms,之后靠
  // mtime 指纹命中缓存)。best-effort,失败了请求那一刻自己会重扫。
  // 多人模式下缓存键带 userId(各人扫各自的 CLI 配置目录),所以要按人各热一遍 ——
  // 只热 null 那一份等于热了一个谁也用不到的条目。
  void (async () => {
    const [{ warmSkills }, { projects, users }] = await Promise.all([import("./skills.js"), import("./db/schema.js")]);
    const { db } = await import("./db/index.js");
    const { isMultiUser } = await import("./auth/mode.js");
    const userIds = (await isMultiUser())
      ? (await db.select({ id: users.id }).from(users)).map((u) => u.id)
      : [null];
    warmSkills((await db.select().from(projects)).map((p) => p.repoPath), userIds);
  })().catch(() => {});
  return {
    api,
    // 身份闸被 `guardMonitorHook` 包着：内置 Monitor 改道 hook 那条路径上，**身份闸自己**抛的
    // 异常（它要查库）也必须收口成一个明确的 deny —— 非 2xx 在 http hook 的契约里等于放行，
    // 而放过去的内置 Monitor 照样活不过这一轮（monitor-hook-failsafe.ts）。
    // 每个接口响应都带上本机此刻这份前端的指纹，排在各道闸外面，被拒的响应也带（web-build.ts）。
    outer(app) {
      app.use("/api/*", webHashHeader());
    },
    wrapAuthGate: guardMonitorHook,
    beforeAuth(app) {
      // 预览资源凭证在已认证的任务入口签发；资源侧再核对有效期、运行代和项目权限。
      previewProxy.mountPreviewProxy(app);
    },
    afterAuth(app: Hono) {
      // 认了身份之后紧接着认资源:`/api/tasks/:id/…` 这类路径一律先过可见性。逐条路由自己
      // 查是漏不完的(那条轴上的端点分散在十几个文件里且还在长),所以做成横切的一道。
      app.use("/api/*", resourceGate());
      // Bot 的回合凭证只读:写只认它自己那条对话上的几件事(bot/gate.ts)。
      app.use("/api/*", botWriteGate());
      // 第三道:个人面资源的写侧。项目轴放行了不代表账号面也放行 —— agent 回合凭证在自己
      // 项目里干活是合法的,但它不该拿 owner 的身份去改执行器/供应商/审查者这些**后续任务
      // 会继承的配置**(auth/personal-gate.ts 顶部)。
      app.use("/api/*", personalWriteGate());
      // 出站接力的「我是谁」。一次接力是 ping → refs → import 好几个来回,分散在四五个文件
      // 里,逐个传 ownerUserId 一定会漏 —— 漏掉的那条会不带 key 发出去,对端多人实例直接
      // 拒收。做成一道横切的 AsyncLocalStorage,出站客户端自己去取(auth/handoff-outbound.ts)。
      app.use("/api/*", async (c, next) => withHandoffActor(ownerIdOf(actorOf(c)), () => next()));
      // 按请求号只执行一次（request-receipts.ts）：排在各道闸之后，被它们拒掉的请求不占请求号。
      app.use("/api/*", requestReceipts());
      // Bot 动作的后果（「同一条最多重派一次」）排在回放之后：重试回放上一次的答复，不再算一次（bot/gate.ts）。
      app.use("/api/*", botActionEffects());
    },
    pages(app) {
      mountReviewVideos(app);
      mountMobilePages(app);
    },
    spa: mountSpa,
    upgrades: attachPreviewUpgrades,
    async afterListen({ port, fetch, fail }) {
      const { startRuntimeGateway } = await import("./runtime-channel-gateway.js");
      try { await startRuntimeGateway(port); }
      catch (error) { fail("agent channel gateway failed", error); }
      // 预览实例**不跑调度器**：它连的是主库的快照，一条 cron 到点就会拿真项目目录去派活。
      // 快照压根没搬 schedules / scheduled_messages，这里是同一件事的第二道保险（成本一行）。
      if (IS_PREVIEW_INSTANCE) {
        console.log("[navi] 预览实例：调度器没启动（不会到点派活、不会到点发消息）");
      } else {
        try {
          schedulesModule.startScheduler();
          void import("./executors/confine-job.js").then(({ warmJobHolder }) => warmJobHolder())
            .catch((error) => console.error("[navi] PowerShell 预热失败:", error));
          void import("./executors/model-probe.js")
            .then(({ startClaudeModelRefreshLoop }) => startClaudeModelRefreshLoop())
            .catch((error) => console.error("[navi] Claude 模型目录定时检查启动失败:", error));
          // 飞书长连接（没配凭证就什么都不做）。同一个库起了多个实例（没拿到单实例锁）时不连：
          // 飞书长连接是集群模式，两个客户端会随机分走事件。通道以绑定者身份调本进程的路由，
          // 所以要传 app.fetch —— 走完整的鉴权与可见性中间件（im/navi-client.ts）。
          // 系统通知（客户端弹的横幅）：同飞书推送一套判据，对账驱动（system-notify.ts）。
          void import("./system-notify.js")
            .then(({ startSystemNotify }) => startSystemNotify())
            .catch((error) => console.error("[navi] 系统通知启动失败:", error));
          void import("./bot/notify.js")
            .then(({ startBotReplyNotify }) => startBotReplyNotify())
            .catch((error) => console.error("[navi] Bot 回复通知启动失败:", error));
          void import("./im/channel.js")
            .then(({ startFeishuChannel }) => startFeishuChannel({ fetch, exclusive: singletonLock !== null }))
            .catch((error) => console.error("[navi] 飞书通道启动失败:", error));
          // 绑了 Hub 就拨出隧道（hub-local/connector.ts）。Hub 发来的请求进的也是 app.fetch，走完整的身份闸和
          // 可见性中间件。同一个库起了多个实例时不连：同一把机器身份只能有一条隧道，新的会把旧的顶掉。
          // Hub 上没记下、要撤回的绑定（hub-local/cleanup.ts）也由这一份进程重试。
          if (singletonLock !== null) {
            void import("./hub-local/connector.js")
              .then(({ hubConnector }) => hubConnector.start(fetch))
              .catch((error) => console.error("[navi] Hub 连接器启动失败:", error));
            void import("./hub-local/cleanup.js")
              .then(({ startHubCleanups }) => startHubCleanups())
              .catch((error) => console.error("[navi] 撤回 Hub 绑定的重试启动失败:", error));
            // 系统通知顺带交给 Hub，发到手机上（hub-local/notices.ts）。
            void import("./hub-local/notices.js")
              .then(({ startHubNotices }) => startHubNotices())
              .catch((error) => console.error("[navi] 手机通知启动失败:", error));
          }
        } catch (e) {
          fail("scheduler failed to start", e);
        }
      }
    },
  };
}
