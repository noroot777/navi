// Bot 在自己回合里用的工具（docs/bots.md §2、§4–§6）：派活、查自己的账本、查用户的工作回顾、管自己的定时、搜它和用户的
// 完整聊天记录。别的身份调会被服务端拒（server/src/bot/turn-routes.ts、schedule-routes.ts；搜聊天记录按回合凭证认是哪个 Bot）。
// 答派出任务的提问、重派失败的任务，用的是现成的 answer_question / run_task（服务端只对 Bot 自己派的任务放行，bot/gate.ts）。
// 搜聊天记录：压缩只改变模型看得到什么，完整记录一直都在，摘要里丢了的原话、编号、当时的结论用它找回。
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { call, fail, ok } from "../runtime.js";
import { REVIEWER, reviewChoiceOf } from "../schemas.js";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

export function registerBotTools(server: McpServer): void {
  server.registerTool(
    "dispatch_task",
    {
      title: "派一条任务（Bot）",
      description: "只有 Bot 能用：在你看得见的项目里派一条普通任务，建好就开跑（照常工作区、审查、验收）。"
        + "正文只写这件事需要的信息：要做什么、在哪、验收标准；别带你的记忆和别的项目的内容。"
        + "交给哪个执行器由 Navi 定（用户这句话里 @ 的 > 你的派活默认 > 项目默认），不用你选。它完成、失败、提问时 Navi 会叫醒你。",
      inputSchema: {
        projectId: z.string().min(1).describe("目标项目 id（list_projects 里的）"),
        title: z.string().min(1).max(120),
        body: z.string().min(1).describe("交给执行者的完整说明"),
        attachments: z.array(z.string().min(1)).optional().describe("一起交过去的附件：用户发给你的那几份，照消息里的路径原样写；正文里提到的都要放进来"),
        directionToken: z.string().min(1).describe("引出这次派活的那句用户方向附带的 directionToken，原样传入（交给谁按那句话算）"),
        reviewer: REVIEWER,
      },
    },
    async ({ projectId, title, body, attachments, directionToken, reviewer }) => {
      try { return ok(await call("POST", "/bot-turn/dispatch", { projectId, title, body, attachments, directionToken, review: reviewChoiceOf(reviewer) })); }
      catch (e) { return fail(e); }
    },
  );

  server.registerTool(
    "read_bot_ledger",
    {
      title: "查账本（Bot）",
      annotations: { readOnlyHint: true },
      description: "只有 Bot 能用：查你自己的账本 —— 哪天派了什么、哪条完成 / 失败 / 提问、代答了什么、重派了哪条、记忆增改删、定时运行。"
        + "由 Navi 自动记，按天查；不给日期就是今天。用户问「你干了什么」用它；问「我 / 我们干了什么」查 read_work_retro。",
      inputSchema: {
        day: day.optional().describe("查这一天"),
        since: day.optional().describe("从这一天起（含）"),
        until: day.optional().describe("到这一天止（含）"),
      },
    },
    async ({ day: one, since, until }) => {
      try {
        const params = new URLSearchParams();
        if (one) params.set("day", one);
        if (since) params.set("since", since);
        if (until) params.set("until", until);
        return ok(await call("GET", `/bot-turn/ledger${params.size ? `?${params}` : ""}`));
      } catch (e) { return fail(e); }
    },
  );

  server.registerTool(
    "search_conversation",
    {
      title: "搜聊天记录",
      annotations: { readOnlyHint: true },
      description: "（仅 Bot）按关键词搜你和用户的完整聊天记录，包括已经压缩成摘要、被清空的那些。空格分隔 = 同时包含。"
        + "返回时刻、谁说的、命中片段，以及 inContext：false = 已压缩进摘要或被清空，只能靠搜；"
        + "true = 还没被压缩或清空，但不保证原话就在你眼前（新起的上下文只按预算带最近一段原话），拿不准就以搜到的原话为准。",
      inputSchema: {
        query: z.string().min(1),
        limit: z.number().int().min(1).max(50).optional().describe("最多返回几条，缺省 20，新的在前"),
      },
    },
    async ({ query, limit }) => {
      try {
        const params = new URLSearchParams({ q: query });
        if (limit) params.set("limit", String(limit));
        return ok(await call("GET", `/bots/self/history?${params}`));
      } catch (e) { return fail(e); }
    },
  );

  server.registerTool(
    "read_work_retro",
    {
      title: "查工作回顾（Bot）",
      annotations: { readOnlyHint: true },
      description: "只有 Bot 能用：查用户（和团队）在你看得见的项目里做了什么 —— 工作回顾里按「事」整理的经过和关键决策，跨项目。"
        + "用户问「我 / 我们哪天干了什么」用它；问「你干了什么」查 read_bot_ledger。不给日期就是今天，一次至多 31 天。"
        + "那天回顾还没整理完时不给半截的回顾，退回那天有动静的任务列表（fallback），note 里写着是哪几天 —— 回答时照实说明。",
      inputSchema: {
        day: day.optional().describe("查这一天"),
        since: day.optional().describe("从这一天起（含）"),
        until: day.optional().describe("到这一天止（含）"),
        q: z.string().max(200).optional().describe("关键词（空格分开，都要命中）"),
        projectIds: z.array(z.string().min(1)).optional().describe("只看这几个项目（list_projects 里的 id）；不给 = 看得见的全部"),
      },
    },
    async ({ day: one, since, until, q, projectIds }) => {
      try {
        const params = new URLSearchParams();
        if (one) params.set("day", one);
        if (since) params.set("since", since);
        if (until) params.set("until", until);
        if (q) params.set("q", q);
        if (projectIds?.length) params.set("projects", projectIds.join(","));
        return ok(await call("GET", `/bot-turn/retro${params.size ? `?${params}` : ""}`));
      } catch (e) { return fail(e); }
    },
  );

  const timing = {
    kind: z.enum(["once", "cron"]).describe("once = 到 at 那一刻跑一次；cron = 按 cron 周期跑"),
    at: z.string().optional().describe("once 用：ISO 时刻，带时区，例如 2026-12-15T09:00:00+08:00"),
    cron: z.string().optional().describe("cron 用：五段式 分 时 日 月 周（本机时区），例如 0 9 * * 1-5 = 工作日 9 点；相邻两次至少隔 15 分钟"),
  };
  const message = z.string().min(1).max(500).describe("到点送进这条对话的那句指令，写成到时候你自己看得懂、能直接照做的一句话");

  server.registerTool(
    "list_schedules",
    {
      title: "列出定时（Bot）",
      annotations: { readOnlyHint: true },
      description: "只有 Bot 能用：列出你自己的全部定时（含暂停的、跑过的一次性），带下一次运行时间。",
      inputSchema: {},
    },
    async () => {
      try { return ok(await call("GET", "/bot-turn/schedules")); }
      catch (e) { return fail(e); }
    },
  );

  server.registerTool(
    "create_schedule",
    {
      title: "建定时（Bot）",
      description: "只有 Bot 能用：给自己建一条定时。到点 Navi 把 message 作为一条消息送进这条对话（标明是定时送来的），你照它去做。"
        + "用户说「每天 9 点……」「明早提醒我……」时用；建好在回复里跟用户确认时间和要做的事。你暂停时定时不触发。",
      inputSchema: { ...timing, message },
    },
    async (input) => {
      try { return ok(await call("POST", "/bot-turn/schedules", input)); }
      catch (e) { return fail(e); }
    },
  );

  server.registerTool(
    "update_schedule",
    {
      title: "改定时（Bot）",
      description: "只有 Bot 能用：改你的一条定时。给 kind / at / cron 是改时间（照新的重新排上）；给 message 是改指令；"
        + "只给 enabled 是暂停（false）/ 恢复（true）。",
      inputSchema: {
        scheduleId: z.string().min(1).describe("list_schedules 里的 id"),
        kind: timing.kind.optional(), at: timing.at, cron: timing.cron, message: message.optional(),
        enabled: z.boolean().optional(),
      },
    },
    async ({ scheduleId, ...patch }) => {
      try { return ok(await call("PATCH", `/bot-turn/schedules/${encodeURIComponent(scheduleId)}`, patch)); }
      catch (e) { return fail(e); }
    },
  );

  server.registerTool(
    "delete_schedule",
    {
      title: "删定时（Bot）",
      description: "只有 Bot 能用：删掉你的一条定时（它到点落下、还没送进对话的那一次也一起撤回）。",
      inputSchema: { scheduleId: z.string().min(1).describe("list_schedules 里的 id") },
    },
    async ({ scheduleId }) => {
      try { return ok(await call("DELETE", `/bot-turn/schedules/${encodeURIComponent(scheduleId)}`)); }
      catch (e) { return fail(e); }
    },
  );
}
