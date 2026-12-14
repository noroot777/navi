// Bot 的「记住」工具（docs/bots.md §3）：新增 / 改写 / 删除一条记忆，只此一个。
//
// 只有 Bot 的回合才有：普通任务看见一个用不了的工具只会去试。MCP 起来时带着回合身份问一次服务端
// （GET /tasks/<自己>/bot-memory），答 200 才注册；问不到（服务在重启）这一轮就没有这个工具 ——
// 宁可少一个工具，也不让普通任务多一个。
//
// 规矩全在服务端（server/src/bot/memory-remember.ts）：字数、工作状态、意思相近、上限。被退回来的时候
// 服务端那句话就是给 Bot 看的下一步，原样交回去。
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { call, ok, probe, SOURCE_TASK_ID } from "../runtime.js";

const PROBE_TIMEOUT_MS = 3_000;

export async function registerBotMemoryTools(server: McpServer): Promise<void> {
  if (!SOURCE_TASK_ID) return;
  const path = `/tasks/${encodeURIComponent(SOURCE_TASK_ID)}/bot-memory`;
  if ((await probe(path, PROBE_TIMEOUT_MS)) !== 200) return;
  server.registerTool(
    "remember",
    {
      title: "记住",
      description: "增、改、删你的长期记忆（整本每轮都附在消息开头，按 #编号指代）。"
        + "一条只写一句话、不超过 60 字；只记用户的偏好、约定、项目里的固定事实，不记进度、提交号、任务 id、这一次的临时要求。"
        + "add 时如果已有意思相近的，会被退回并列出那几条：同一件事就 edit 改写其中一条，另一件事就带上 unrelatedTo 再 add。"
        + "满了（40 条）要先合并或删除。",
      inputSchema: {
        action: z.enum(["add", "edit", "delete"]),
        text: z.string().optional().describe("add / edit：这条记忆的完整一句话"),
        no: z.number().int().positive().optional().describe("edit / delete：要改的那条的编号（#后面的数）"),
        unrelatedTo: z.array(z.number().int().positive()).optional().describe("add 被退回后：确认与这些编号的记忆说的不是同一件事"),
        reason: z.string().optional().describe("delete：为什么删"),
      },
    },
    async (input) => {
      try {
        const result = (await call("POST", path, input)) as { message: string };
        return ok(result.message);
      } catch (e) {
        // 被退回不是故障：服务端那句话就是下一步该怎么做。
        const body = (e as { body?: string }).body;
        let said = e instanceof Error ? e.message : String(e);
        try { said = (JSON.parse(body ?? "") as { error?: string }).error ?? said; } catch { /* 用原话 */ }
        return { isError: true, content: [{ type: "text" as const, text: said }] };
      }
    },
  );
}
