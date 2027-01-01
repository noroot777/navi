// 只有 Bot 有的两个工具：「记住」（docs/bots.md §3）新增 / 改写 / 删除一条记忆；`recap_only`（§7「通知」）声明这一轮只是复述。
//
// 普通任务没有它们：普通任务看见一个用不了的工具只会去试。MCP 起来时带着回合身份问一次服务端
// （GET /tasks/<自己>/bot-memory），答 200 才注册，答别的（不是 Bot）就不注册。问不到（服务在重启）不能
// 让这一整轮都没有它们：先照常连上，后台每隔几秒再问，问到 200 再注册（SDK 随即发 tools/list_changed，
// CLI 重拉工具清单），最多等 RETRY_WINDOW_MS。
//
// 「记住」的规矩全在服务端（server/src/bot/memory-remember.ts）：字数、工作状态、意思相近、上限。被退回来的时候
// 服务端那句话就是给 Bot 看的下一步，原样交回去。
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { call, ok, probe, SOURCE_TASK_ID } from "../runtime.js";

const PROBE_TIMEOUT_MS = 3_000;
const RETRY_EVERY_MS = 3_000;
const RETRY_WINDOW_MS = 90_000;

export async function registerBotMemoryTools(server: McpServer): Promise<void> {
  if (!SOURCE_TASK_ID) return;
  const path = `/tasks/${encodeURIComponent(SOURCE_TASK_ID)}/bot-memory`;
  const first = await probe(path, PROBE_TIMEOUT_MS);
  if (first === 200) return registerAll(server, path);
  // 服务答了话（404 = 不是 Bot、401 = 凭证不对）就是定论；只有连不上才再问。
  if (first !== null && first < 500) return;
  const deadline = Date.now() + RETRY_WINDOW_MS;
  const retry = async (): Promise<void> => {
    const status = await probe(path, PROBE_TIMEOUT_MS);
    if (status === 200) return registerAll(server, path);
    if (status !== null && status < 500) return;
    if (Date.now() < deadline) setTimeout(() => void retry(), RETRY_EVERY_MS).unref();
  };
  setTimeout(() => void retry(), RETRY_EVERY_MS).unref();
}

function registerAll(server: McpServer, path: string): void {
  registerRemember(server, path);
  registerRecapOnly(server);
}

/** 只留一条记录：服务端从这一轮的执行记录里认它（server/src/bot/notify.ts），不用另发请求。 */
function registerRecapOnly(server: McpServer): void {
  server.registerTool(
    "recap_only",
    {
      title: "只是复述",
      description: "声明这一轮只是把派出去的任务的结果（完成、失败、验证没过、审查结论）复述给用户：那件事已经通知过他一次，调了这个，你这一轮就不再弹第二条通知。"
        + "叫他去验收、去任务里看报告也算复述。要说的话想好了、开口之前调一次。只要有一句是要用户在这里回答、确认、拿主意或者提供东西的，就别调 —— 调了他不会知道你在等他。",
      inputSchema: {},
    },
    async () => ok("记下了：这一轮说完不再弹通知。"),
  );
}

function registerRemember(server: McpServer, path: string): void {
  server.registerTool(
    "remember",
    {
      title: "记住",
      description: "增、改、删你的长期记忆（整本每轮都附在消息开头，按 #编号指代）。"
        + "一条只写一句话、不超过 60 字；只记用户的偏好、约定、项目里的固定事实，不记进度、提交号、任务 id、这一次的临时要求。"
        + "add 时如果已有意思相近的，会被退回并列出那几条：同一件事就 edit 改写其中一条，另一件事就带上 unrelatedTo 再 add。"
        + "满了（40 条）要先合并或删除。"
        + "edit / delete 的那条要是在你看到之后被用户或整理改过，会被退回并给出它现在的样子：看过还要改 / 删，就带上 was 再调一次。",
      inputSchema: {
        action: z.enum(["add", "edit", "delete"]),
        text: z.string().optional().describe("add / edit：这条记忆的完整一句话"),
        no: z.number().int().positive().optional().describe("edit / delete：要改的那条的编号（#后面的数）"),
        unrelatedTo: z.array(z.number().int().positive()).optional().describe("add 被退回后：确认与这些编号的记忆说的不是同一件事"),
        reason: z.string().optional().describe("delete：为什么删"),
        was: z.string().optional().describe("edit / delete 被退回后：那条现在的那句话（确认你是看着它改 / 删的）"),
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
