// Bot 自己用的工具（docs/bots.md §2）：搜它和用户的完整聊天记录。压缩只改变模型看得到什么，完整记录一直都在，
// 摘要里丢了的原话、编号、当时的结论用它找回。只有 Bot 对话的回合能用（服务端按回合凭证认是哪个 Bot）。
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { call, fail, ok } from "../runtime.js";

export function registerBotTools(server: McpServer): void {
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
