// Bot 在自己回合里用的两件（docs/bots.md §4、§6）：派活、查自己的账本。别的身份调会被服务端拒（server/src/bot/turn-routes.ts）。
// 答派出任务的提问、重派失败的任务，用的是现成的 answer_question / run_task（服务端只对 Bot 自己派的任务放行，bot/gate.ts）。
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
}
