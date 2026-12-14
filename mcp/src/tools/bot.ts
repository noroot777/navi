// Bot 在自己回合里用的工具（docs/bots.md §2、§4、§6）：派活、查自己的账本、搜它和用户的完整聊天记录。别的身份调会被
// 服务端拒（server/src/bot/turn-routes.ts；搜聊天记录按回合凭证认是哪个 Bot）。
// 答派出任务的提问、重派失败的任务，用的是现成的 answer_question / run_task（服务端只对 Bot 自己派的任务放行，bot/gate.ts）。
// 搜聊天记录：压缩只改变模型看得到什么，完整记录一直都在，摘要里丢了的原话、编号、当时的结论用它找回。
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { call, fail, ok } from "../runtime.js";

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
        directionToken: z.string().min(1).describe("引出这次派活的那句用户方向附带的 directionToken，原样传入（交给谁按那句话算）"),
      },
    },
    async ({ projectId, title, body, directionToken }) => {
      try { return ok(await call("POST", "/bot-turn/dispatch", { projectId, title, body, directionToken })); }
      catch (e) { return fail(e); }
    },
  );

  server.registerTool(
    "read_bot_ledger",
    {
      title: "查账本（Bot）",
      annotations: { readOnlyHint: true },
      description: "只有 Bot 能用：查你自己的账本 —— 哪天派了什么、哪条完成 / 失败 / 提问、代答了什么、重派了哪条、记忆增改删、定时运行。"
        + "由 Navi 自动记，按天查；不给日期就是今天。",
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
}
